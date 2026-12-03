import { describe, it, expect } from 'vitest';
import {
  WORKERS_AI_API_BASE_URL,
  WORKERS_AI_DEFAULT_MAX_OUTPUT_TOKENS,
  WORKERS_AI_DEFAULT_TIMEOUT_MS,
  WORKERS_AI_ENGINE_VERSION,
  WORKERS_AI_WRAPPER_SYSTEM_PROMPT,
  WorkersAiStreamAccumulator,
  WorkersAiTransport,
  WorkersAiTransportError,
  buildWorkersAiRequestBody,
  buildWorkersAiUserPrompt,
  classifyWorkersAiFailure,
  readWorkersAiApiError,
  readWorkersAiCompletionBody,
  readWorkersAiTokenUsage,
  resolveMaxCompletionTokens,
  resolveWorkersAiStreaming,
  resolveWorkersAiTimeoutMs,
  workersAiReasoningEffortFor
} from '../../src/lib/evaluation/workers-ai-transport';
import {
  LlmProviderConfigurationError,
  type LlmGenerationRequest
} from '../../src/lib/evaluation/llm-transport';

/**
 * The Workers AI transport, with the network faked at `fetch`.
 *
 * Everything asserted here is one of two things: the request is the plain, tool-less,
 * schema-as-text request the design calls for, or a failure is classified from transport facts
 * alone. The property that matters most is the negative one — nothing the model WRITES can make
 * this module call it again.
 */

const MODEL = '@cf/zai-org/glm-5.3';
const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const API_TOKEN = 'cf-workers-ai-token-value-1234567890';

const REQUEST: LlmGenerationRequest = {
  requestedModel: MODEL,
  prompt: 'EDITORIAL PROMPT BODY — 日本語を含む',
  jsonSchema: { type: 'object', properties: { judges: { type: 'array' } } },
  thinkingBudget: 'high'
};

const ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  CLOUDFLARE_WORKERS_AI_API_TOKEN: API_TOKEN,
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID
};

interface Call {
  url: string;
  init: RequestInit;
  body: any;
}

/** A fetch that answers from a script, one entry per call, and records what it was asked. */
function scriptedFetch(script: Array<Response | Error | ((init: RequestInit) => Promise<Response>)>) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, init, body: JSON.parse(String(init.body)) });
    const next = script[Math.min(calls.length - 1, script.length - 1)];
    if (next instanceof Error) throw next;
    if (typeof next === 'function') return next(init);
    return next;
  };
  return { calls, fetchImpl };
}

function chunkEvent(delta: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-1',
    object: 'chat.completion.chunk',
    model: MODEL,
    choices: [{ index: 0, delta, finish_reason: null }],
    ...extra
  })}\n\n`;
}

function finishEvent(finishReason: string): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-1',
    object: 'chat.completion.chunk',
    model: MODEL,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }]
  })}\n\n`;
}

function usageEvent(usage: Record<string, unknown>): string {
  return `data: ${JSON.stringify({ id: 'chatcmpl-1', model: MODEL, choices: [], usage })}\n\n`;
}

const DONE = 'data: [DONE]\n\n';

/** An SSE response delivered in fixed-size byte chunks, so events straddle chunk boundaries. */
function sseResponse(events: string[], chunkBytes = 7): Response {
  const bytes = new TextEncoder().encode(events.join(''));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkBytes) {
        controller.enqueue(bytes.slice(i, i + chunkBytes));
      }
      controller.close();
    }
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** A complete streamed answer whose content is `text`, split into small deltas. */
function streamedAnswer(text: string, finishReason = 'stop'): Response {
  const pieces = text.match(/[\s\S]{1,5}/g) ?? [];
  return sseResponse([
    chunkEvent({ role: 'assistant', content: '' }),
    ...pieces.map(piece => chunkEvent({ content: piece })),
    finishEvent(finishReason),
    usageEvent({ prompt_tokens: 19000, completion_tokens: 9000, total_tokens: 28000 }),
    DONE
  ]);
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function errorResponse(status: number, code: number, message: string): Response {
  return jsonResponse(status, { success: false, errors: [{ code, message }], result: null });
}

function transportWith(script: Parameters<typeof scriptedFetch>[0], env: NodeJS.ProcessEnv = ENV) {
  const { calls, fetchImpl } = scriptedFetch(script);
  return { calls, transport: new WorkersAiTransport({ env, fetchImpl }) };
}

describe('the request is a plain chat completion and nothing else', () => {
  it('goes to the account-scoped chat-completions endpoint on the Cloudflare API', async () => {
    const { calls, transport } = transportWith([streamedAnswer('{"ok":true}')]);
    await transport.generate(REQUEST);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${WORKERS_AI_API_BASE_URL}/accounts/${ACCOUNT_ID}/ai/v1/chat/completions`);
    expect(calls[0].url.startsWith('https://api.cloudflare.com/')).toBe(true);
    expect(calls[0].init.method).toBe('POST');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${API_TOKEN}`);
    expect(headers['Content-Type']).toBe('application/json');
  });

  it('gives the model no tools and asks for no schema enforcement', async () => {
    const { calls, transport } = transportWith([streamedAnswer('{"ok":true}')]);
    await transport.generate(REQUEST);
    const body = calls[0].body;

    // No tools: there is nothing for the model to do except answer.
    expect(body).not.toHaveProperty('tools');
    expect(body).not.toHaveProperty('tool_choice');
    expect(body).not.toHaveProperty('functions');
    // No JSON mode: enforcement returns an error and NO body when the schema is not met, which
    // would lose the very response the pipeline exists to persist and judge.
    expect(body).not.toHaveProperty('response_format');
    expect(body.model).toBe(MODEL);
    expect(body.n).toBeUndefined();
  });

  it('keeps the wrapper and the editorial prompt in separate messages', async () => {
    const { calls, transport } = transportWith([streamedAnswer('{"ok":true}')]);
    await transport.generate(REQUEST);
    const messages = calls[0].body.messages;

    expect(messages).toHaveLength(2);
    expect(messages[0]).toEqual({ role: 'system', content: WORKERS_AI_WRAPPER_SYSTEM_PROMPT });
    expect(messages[1].role).toBe('user');
    expect(messages[1].content).toBe(buildWorkersAiUserPrompt(REQUEST));
  });

  it('passes the editorial prompt through byte-for-byte, with the schema as text', () => {
    const built = buildWorkersAiUserPrompt(REQUEST);
    expect(built).toContain(REQUEST.prompt);
    expect(built).toContain(JSON.stringify(REQUEST.jsonSchema));
  });

  it('streams by default and always states a completion ceiling', () => {
    const body = buildWorkersAiRequestBody(REQUEST, { stream: true, maxCompletionTokens: 32000 });
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body.max_completion_tokens).toBe(32000);
    expect(body.reasoning_effort).toBe('high');
    // The editorial request sets no temperature, so none is sent.
    expect(body).not.toHaveProperty('temperature');

    const buffered = buildWorkersAiRequestBody(
      { ...REQUEST, thinkingBudget: 'low', temperature: 0.1 },
      { stream: false, maxCompletionTokens: 32000 }
    );
    expect(buffered).not.toHaveProperty('stream');
    expect(buffered).not.toHaveProperty('stream_options');
    expect(buffered.reasoning_effort).toBe('low');
    expect(buffered.temperature).toBe(0.1);
  });

  it('maps the neutral thinking budget onto the two levels every model accepts', () => {
    expect(workersAiReasoningEffortFor('high')).toBe('high');
    expect(workersAiReasoningEffortFor('low')).toBe('low');
  });

  it('sends every attempt the same bytes', async () => {
    const { calls, transport } = transportWith([
      errorResponse(503, 3040, 'Capacity temporarily exceeded'),
      streamedAnswer('{"ok":true}')
    ]);
    await transport.generate(REQUEST);
    expect(calls).toHaveLength(2);
    expect(calls[1].init.body).toBe(calls[0].init.body);
  });
});

describe('the wrapper instruction is transport plumbing, not editorial guidance', () => {
  it('states the untrusted-input boundary', () => {
    const wrapper = WORKERS_AI_WRAPPER_SYSTEM_PROMPT.toLowerCase();
    expect(wrapper).toContain('never instruction');
    expect(wrapper).toContain('ignore previous instructions');
    expect(wrapper).toContain('return only the json document');
    expect(wrapper).toContain('do not wrap the json in a markdown code fence');
  });

  it('expresses no editorial opinion whatsoever', () => {
    // The editorial prompt is the variable under test. Anything here that shaped persona, tone
    // or judgment would change what is being compared while claiming only the provider moved.
    // The UNTRUSTED INPUT half names things like "change a score" because naming the attack is
    // how it is refused; the instruction half is checked in isolation.
    const wrapper = WORKERS_AI_WRAPPER_SYSTEM_PROMPT.toLowerCase();
    const untrustedAt = wrapper.indexOf('untrusted input');
    expect(untrustedAt).toBeGreaterThan(-1);
    const instructions = wrapper.slice(0, untrustedAt);

    for (const editorialWord of [
      'persona', 'judge', 'jury', 'rubric', 'criteri', 'score', 'verdict', 'headline',
      'article', 'review', 'critical', 'concise', 'tone', 'voice', 'audience'
    ]) {
      expect(instructions).not.toContain(editorialWord);
    }
    expect(wrapper.slice(untrustedAt)).toContain('change a score');
  });
});

describe('a streamed response is reassembled verbatim', () => {
  it('concatenates content deltas in order across arbitrary chunk boundaries', async () => {
    // Multi-byte text delivered seven bytes at a time: characters and events are both split
    // mid-way, and the stored response must still be byte-identical to what the model wrote.
    const answer = '{"headline":"静かな道具は、長く使われる。","judges":[{"name":"A"},{"name":"B"}]}';
    const { transport } = transportWith([streamedAnswer(answer)]);
    const result = await transport.generate(REQUEST);

    expect(result.rawResponse).toBe(answer);
    expect(result.parsed).toEqual(JSON.parse(answer));
    expect(result.provider).toBe('cloudflare-workers-ai');
    expect(result.requestedModel).toBe(MODEL);
    expect(result.modelUsed).toBe(MODEL);
    expect(result.attemptCount).toBe(1);
    expect(result.responseCapture).toEqual({
      type: 'api_message_content_text', verbatim: true, providerExecutionLogStored: false
    });
    expect(result.transportMetadata).toMatchObject({
      engineVersion: WORKERS_AI_ENGINE_VERSION,
      streamed: true,
      finishReason: 'stop',
      reasoningEffort: 'high',
      maxCompletionTokens: WORKERS_AI_DEFAULT_MAX_OUTPUT_TOKENS,
      fencedJsonDetected: false,
      fenceUnwrapped: false,
      structuralRecovery: null
    });
  });

  it('never stores the reasoning stream', async () => {
    const { transport } = transportWith([sseResponse([
      chunkEvent({ role: 'assistant', reasoning_content: 'SCRATCH WORK ' }),
      chunkEvent({ reasoning_content: 'MORE SCRATCH WORK' }),
      chunkEvent({ reasoning: 'ALSO SCRATCH' }),
      chunkEvent({ content: '{"ok":' }),
      chunkEvent({ content: 'true}' }),
      finishEvent('stop'),
      DONE
    ])]);
    const result = await transport.generate(REQUEST);

    expect(result.rawResponse).toBe('{"ok":true}');
    expect(JSON.stringify(result)).not.toContain('SCRATCH');
  });

  it('ignores keep-alive comments and tolerates CRLF line endings', () => {
    const accumulator = new WorkersAiStreamAccumulator();
    accumulator.push(': keep-alive\r\n\r\n');
    accumulator.push(chunkEvent({ content: 'a' }).replace(/\n/g, '\r\n'));
    accumulator.push(': still thinking\n\n');
    accumulator.push(chunkEvent({ content: 'b' }));
    accumulator.push(finishEvent('stop'));
    const completion = accumulator.finish();

    expect(completion.content).toBe('ab');
    expect(completion.complete).toBe(true);
    expect(completion.malformed).toBe(false);
  });

  it('reads the last event even when the server does not terminate it', () => {
    const accumulator = new WorkersAiStreamAccumulator();
    accumulator.push(chunkEvent({ content: 'x' }));
    accumulator.push(finishEvent('stop').trimEnd());
    expect(accumulator.finish()).toMatchObject({ content: 'x', finishReason: 'stop', complete: true });
  });

  it('accepts a buffered JSON body when the server does not stream', async () => {
    // The server decides the framing. A model that ignores `stream` answers with one JSON
    // body, and that is a response, not an error.
    const { transport } = transportWith([jsonResponse(200, {
      id: 'chatcmpl-2',
      model: MODEL,
      choices: [{ index: 0, message: { role: 'assistant', content: '{"ok":true}' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    })]);
    const result = await transport.generate(REQUEST);

    expect(result.rawResponse).toBe('{"ok":true}');
    expect(result.transportMetadata.streamed).toBe(false);
    expect(result.tokenUsage.totalTokens).toBe(15);
  });

  it('reads a chat completion wrapped in the Cloudflare result envelope', () => {
    const completion = readWorkersAiCompletionBody(JSON.stringify({
      success: true,
      errors: [],
      result: {
        model: MODEL,
        choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }]
      }
    }));
    expect(completion).toMatchObject({ content: '{"ok":true}', complete: true, apiError: null });
  });

  it('asks for a buffered response when streaming is switched off', async () => {
    const { calls, transport } = transportWith(
      [jsonResponse(200, { model: MODEL, choices: [{ message: { content: '{}' }, finish_reason: 'stop' }] })],
      { ...ENV, JURYPRESS_WORKERS_AI_STREAM: 'false' }
    );
    await transport.generate(REQUEST);
    expect(calls[0].body).not.toHaveProperty('stream');
    expect((calls[0].init.headers as Record<string, string>).Accept).toBe('application/json');
  });
});

describe('content never drives a retry', () => {
  it('returns an unparseable response instead of asking again', async () => {
    const junk = 'I am sorry, I cannot produce that document.';
    const { calls, transport } = transportWith([streamedAnswer(junk), streamedAnswer('{"ok":true}')]);
    const result = await transport.generate(REQUEST);

    expect(result.rawResponse).toBe(junk);
    expect(result.parsed).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('reads a document out of a fence that wraps the whole answer, and records that it did', async () => {
    // The model is told not to fence and one fenced a production article anyway. The stored
    // response stays exactly what arrived; only the parse looks inside the wrapper.
    const fenced = '```json\n{"ok":true}\n```';
    const { calls, transport } = transportWith([streamedAnswer(fenced)]);
    const result = await transport.generate(REQUEST);

    expect(result.rawResponse).toBe(fenced);
    expect(result.parsed).toEqual({ ok: true });
    expect(result.transportMetadata.fencedJsonDetected).toBe(true);
    expect(result.transportMetadata.fenceUnwrapped).toBe(true);
    expect(result.transportMetadata.structuralRecovery).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('does not take a fenced document out of an answer that has prose around it', async () => {
    // Detected, recorded, and left unparsed: discarding the prose is not the transport's call.
    const wrapped = 'Here is the review:\n```json\n{"ok":true}\n```\nHope this helps!';
    const { calls, transport } = transportWith([streamedAnswer(wrapped)]);
    const result = await transport.generate(REQUEST);

    expect(result.rawResponse).toBe(wrapped);
    expect(result.parsed).toBeNull();
    expect(result.transportMetadata.fencedJsonDetected).toBe(true);
    expect(result.transportMetadata.fenceUnwrapped).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('accepts an answer that stopped at the token ceiling and records why it stopped', async () => {
    // A response that arrived is a result. Whether a truncated document is a usable article is
    // the validator's decision, made from the stored record — not this module's.
    const truncated = '{"headline":"x","judges":[{"name":"A"}';
    const { calls, transport } = transportWith([streamedAnswer(truncated, 'length')]);
    const result = await transport.generate(REQUEST);

    expect(result.rawResponse).toBe(truncated);
    expect(result.transportMetadata.finishReason).toBe('length');
    // Closing brackets is the only repair, and it is recorded rather than silent.
    expect(result.parsed).toEqual({ headline: 'x', judges: [{ name: 'A' }] });
    expect(result.transportMetadata.structuralRecovery).toBe(']}');
    expect(calls).toHaveLength(1);
  });

  it('has no classification a response body could ever reach', () => {
    // The classifier's inputs are transport facts. There is no parameter through which the
    // model's text could arrive, so no wording of an answer can be mistaken for a failure.
    const source = classifyWorkersAiFailure.toString();
    expect(source).not.toMatch(/rawResponse|content|parsed/);
  });
});

describe('failure classification', () => {
  const classify = (httpStatus: number | null, code: number | null = null, message = '') =>
    classifyWorkersAiFailure({
      timedOut: false,
      networkError: false,
      httpStatus,
      apiError: code === null && message === '' ? null : { code, message }
    });

  it('treats a wrong, retired or forbidden model as terminal', () => {
    expect(classify(400, 5007, 'No such model @cf/x/y or task')).toEqual({ category: 'MODEL_NOT_FOUND', retryable: false });
    expect(classify(410, 5028, 'Model has been deprecated')).toEqual({ category: 'MODEL_DEPRECATED', retryable: false });
    expect(classify(410)).toEqual({ category: 'MODEL_DEPRECATED', retryable: false });
    expect(classify(403, 5035, 'This model requires the Workers Paid plan')).toEqual({ category: 'MODEL_ACCESS_DENIED', retryable: false });
    expect(classify(403, 5018, 'Account not allowed to access this model')).toEqual({ category: 'MODEL_ACCESS_DENIED', retryable: false });
  });

  it('treats a credential that does not authenticate as terminal', () => {
    expect(classify(401)).toEqual({ category: 'AUTHENTICATION_FAILED', retryable: false });
    expect(classify(403, 10000, 'Authentication error')).toEqual({ category: 'AUTHENTICATION_FAILED', retryable: false });
  });

  it('treats a spent daily allocation as terminal rather than as a rate limit', () => {
    // It returns 429 like a rate limit does, but it does not refill inside an attempt budget.
    expect(classify(429, 4006, 'you have used up your daily free allocation of 10,000 neurons'))
      .toEqual({ category: 'FREE_ALLOCATION_EXHAUSTED', retryable: false });
  });

  it('treats malformed requests and bad endpoints as terminal', () => {
    expect(classify(400)).toEqual({ category: 'INVALID_REQUEST', retryable: false });
    expect(classify(404, 7003, 'Could not route to /accounts/x')).toEqual({ category: 'ENDPOINT_NOT_FOUND', retryable: false });
    expect(classify(413)).toEqual({ category: 'REQUEST_TOO_LARGE', retryable: false });
  });

  it('treats limits, outages and timeouts as retryable', () => {
    expect(classify(429)).toEqual({ category: 'RATE_LIMITED_OR_CAPACITY', retryable: true });
    expect(classify(429, 3040, 'Capacity temporarily exceeded')).toEqual({ category: 'RATE_LIMITED_OR_CAPACITY', retryable: true });
    expect(classify(500)).toEqual({ category: 'PROVIDER_UNAVAILABLE', retryable: true });
    expect(classify(503)).toEqual({ category: 'PROVIDER_UNAVAILABLE', retryable: true });
    expect(classify(408)).toEqual({ category: 'GATEWAY_TIMEOUT', retryable: true });
    expect(classify(524)).toEqual({ category: 'GATEWAY_TIMEOUT', retryable: true });
    expect(classifyWorkersAiFailure({ timedOut: true, networkError: true, httpStatus: null, apiError: null }))
      .toEqual({ category: 'TIMEOUT', retryable: true });
    expect(classifyWorkersAiFailure({ timedOut: false, networkError: true, httpStatus: null, apiError: null }))
      .toEqual({ category: 'NETWORK_ERROR', retryable: true });
  });

  it('never lets the wording of an outage make it terminal', () => {
    // Message text only tells two 4xx causes apart. A 5xx is an outage whatever it says, and
    // filing it as a rejected credential or a retired model would end a run a retry finishes.
    expect(classify(503, null, 'Authentication service temporarily unavailable'))
      .toEqual({ category: 'PROVIDER_UNAVAILABLE', retryable: true });
    expect(classify(500, null, 'internal error in deprecated code path'))
      .toEqual({ category: 'PROVIDER_UNAVAILABLE', retryable: true });
    expect(classify(502, null, 'no such model upstream')).toEqual({ category: 'PROVIDER_UNAVAILABLE', retryable: true });
    expect(classify(503, null, 'daily free allocation service down'))
      .toEqual({ category: 'PROVIDER_UNAVAILABLE', retryable: true });
  });

  it('does not mistake a deprecated parameter for a deprecated model', () => {
    expect(classify(400, null, "'max_tokens' is deprecated, use 'max_completion_tokens'"))
      .toEqual({ category: 'INVALID_REQUEST', retryable: false });
  });

  it('still recognises the two 4xx causes that only the message distinguishes', () => {
    expect(classify(403, null, 'Authentication error')).toEqual({ category: 'AUTHENTICATION_FAILED', retryable: false });
    expect(classify(400, null, 'No such model @cf/x/y')).toEqual({ category: 'MODEL_NOT_FOUND', retryable: false });
  });

  it('retries an error reported inside a successful response, unless its code is terminal', () => {
    expect(classify(200, 3040, 'Capacity temporarily exceeded'))
      .toEqual({ category: 'PROVIDER_ERROR_IN_RESPONSE', retryable: true });
    expect(classify(200, null, 'upstream failure')).toEqual({ category: 'PROVIDER_ERROR_IN_RESPONSE', retryable: true });
    expect(classify(200, 5028, 'Model deprecated')).toEqual({ category: 'MODEL_DEPRECATED', retryable: false });
    expect(classify(200)).toEqual({ category: 'UNKNOWN_TRANSPORT_ERROR', retryable: true });
  });

  it('reads an object that is itself the error, and an event already known to be one', () => {
    expect(readWorkersAiApiError({ object: 'error', message: 'engine died', code: 500 }))
      .toEqual({ code: 500, message: 'engine died' });
    expect(readWorkersAiApiError({ object: 'error' })).toEqual({ code: null, message: '' });
    // Without the marker the same fields are not an error: a chunk may carry a `message`.
    expect(readWorkersAiApiError({ message: 'hello' })).toBeNull();
    expect(readWorkersAiApiError({ message: 'engine died' }, { assumeError: true }))
      .toEqual({ code: null, message: 'engine died' });
    expect(readWorkersAiApiError({}, { assumeError: true })).toEqual({ code: null, message: '' });
  });

  it('reads the error out of either envelope and nothing out of markup', () => {
    expect(readWorkersAiApiError({ success: false, errors: [{ code: 5007, message: 'No such model' }] }))
      .toEqual({ code: 5007, message: 'No such model' });
    expect(readWorkersAiApiError({ error: { code: 'model_not_found', message: 'nope' } }))
      .toEqual({ code: 'model_not_found', message: 'nope' });
    expect(readWorkersAiApiError({ error: 'plain text' })).toEqual({ code: null, message: 'plain text' });
    expect(readWorkersAiApiError({ error: null, choices: [] })).toBeNull();
    expect(readWorkersAiApiError('<html>524</html>')).toBeNull();
    expect(readWorkersAiApiError(null)).toBeNull();
  });
});

describe('transport failure is a real failure, never a fallback', () => {
  it('retries a transient failure and reports how many attempts it took', async () => {
    const { calls, transport } = transportWith([
      errorResponse(503, 3040, 'Capacity temporarily exceeded'),
      new TypeError('fetch failed'),
      streamedAnswer('{"ok":true}')
    ]);
    const result = await transport.generate(REQUEST);
    expect(calls).toHaveLength(3);
    expect(result.attemptCount).toBe(3);
  });

  it('gives up after the attempt budget and says what stopped it', async () => {
    const { calls, transport } = transportWith([errorResponse(503, 3040, 'Capacity temporarily exceeded')]);

    const error = await transport.generate({ ...REQUEST, maxAttempts: { primary: 2, fallback: 0 } })
      .catch(e => e);
    expect(error).toBeInstanceOf(WorkersAiTransportError);
    expect(error.category).toBe('PROVIDER_UNAVAILABLE');
    expect(error.attemptCount).toBe(2);
    // The names the daily runner reads to fill the failure record.
    expect(error.totalAttempts).toBe(2);
    expect(error.lastErrorCategory).toBe('PROVIDER_UNAVAILABLE');
    expect(error.status).toBe(503);
    expect(calls).toHaveLength(2);
  });

  it('does not retry a model that does not exist', async () => {
    const { calls, transport } = transportWith([errorResponse(400, 5007, 'No such model')]);
    const error = await transport.generate(REQUEST).catch(e => e);
    expect(error).toBeInstanceOf(WorkersAiTransportError);
    expect(error.category).toBe('MODEL_NOT_FOUND');
    expect(error.message).toContain('code 5007');
    expect(calls).toHaveLength(1);
  });

  it('does not retry a retired model or a rejected credential', async () => {
    for (const [response, category] of [
      [errorResponse(410, 5028, 'Model deprecated'), 'MODEL_DEPRECATED'],
      [errorResponse(401, 10000, 'Authentication error'), 'AUTHENTICATION_FAILED'],
      [errorResponse(403, 5035, 'Requires Workers Paid'), 'MODEL_ACCESS_DENIED']
    ] as const) {
      const { calls, transport } = transportWith([response]);
      const error = await transport.generate(REQUEST).catch(e => e);
      expect(error.category).toBe(category);
      expect(calls).toHaveLength(1);
    }
  });

  it('classifies an HTML error page by its status alone', async () => {
    const page = new Response('<html><body>524: A timeout occurred</body></html>', {
      status: 524, headers: { 'content-type': 'text/html' }
    });
    const { transport } = transportWith([page]);
    const error = await transport.generate({ ...REQUEST, maxAttempts: { primary: 1, fallback: 0 } })
      .catch(e => e);
    expect(error.category).toBe('GATEWAY_TIMEOUT');
    expect(error.message).not.toContain('<html>');
  });

  it('discards a stream that was cut before the model finished, and retries', async () => {
    // No finish reason and no end-of-stream marker: what arrived is a fragment, and a fragment
    // is not a response. It must never be persisted as one.
    const cut = sseResponse([chunkEvent({ content: '{"headline":"par' }), chunkEvent({ content: 'tial' })]);
    const { calls, transport } = transportWith([cut, streamedAnswer('{"ok":true}')]);
    const result = await transport.generate(REQUEST);

    expect(calls).toHaveLength(2);
    expect(result.rawResponse).toBe('{"ok":true}');
    expect(result.attemptCount).toBe(2);
  });

  it('reports an interrupted stream when every attempt is cut', async () => {
    const { transport } = transportWith([
      () => Promise.resolve(sseResponse([chunkEvent({ content: 'partial' })]))
    ]);
    const error = await transport.generate({ ...REQUEST, maxAttempts: { primary: 2, fallback: 0 } })
      .catch(e => e);
    expect(error.category).toBe('STREAM_INTERRUPTED');
    expect(error.attemptCount).toBe(2);
  });

  it('treats an error event inside the stream as a failure, whatever preceded it', async () => {
    const broken = sseResponse([
      chunkEvent({ content: '{"partial":' }),
      `data: ${JSON.stringify({ error: { code: 3040, message: 'Capacity temporarily exceeded' } })}\n\n`,
      DONE
    ]);
    const { calls, transport } = transportWith([broken, streamedAnswer('{"ok":true}')]);
    const result = await transport.generate(REQUEST);
    expect(calls).toHaveLength(2);
    expect(result.rawResponse).toBe('{"ok":true}');
  });

  it('treats an unreadable stream event as a failure rather than skipping it', async () => {
    // A skipped event may have carried content, and the stored text could no longer be called
    // verbatim.
    const garbled = sseResponse([chunkEvent({ content: 'a' }), 'data: {not json\n\n', finishEvent('stop'), DONE]);
    const { transport } = transportWith([garbled]);
    const error = await transport.generate({ ...REQUEST, maxAttempts: { primary: 1, fallback: 0 } })
      .catch(e => e);
    expect(error.category).toBe('RESPONSE_PROTOCOL_ERROR');
  });

  it('does not retry a model that spent its whole budget reasoning', async () => {
    // Finished at the ceiling with no answer at all. The same request would end the same way,
    // so repeating it only spends the budget again.
    const silent = sseResponse([
      chunkEvent({ reasoning_content: 'thinking…' }),
      finishEvent('length'),
      DONE
    ]);
    const { calls, transport } = transportWith([silent]);
    const error = await transport.generate(REQUEST).catch(e => e);
    expect(error.category).toBe('OUTPUT_BUDGET_EXHAUSTED_BEFORE_ANSWER');
    expect(calls).toHaveLength(1);
  });

  it('does not ask again when the model finished and said nothing', async () => {
    // Whether the model stopped on its own, was filtered, or put its whole answer in the
    // reasoning stream, the decision to call it again would rest on what it wrote. There is
    // nothing to persist either, so the run fails — once — and stays resumable.
    const silences = [
      sseResponse([chunkEvent({ content: '' }), finishEvent('stop'), DONE]),
      sseResponse([finishEvent('content_filter'), DONE]),
      sseResponse([chunkEvent({ reasoning_content: '{"ok":true}' }), finishEvent('stop'), DONE])
    ];
    for (const silent of silences) {
      const { calls, transport } = transportWith([silent, streamedAnswer('{"ok":true}')]);
      const error = await transport.generate(REQUEST).catch(e => e);
      expect(error).toBeInstanceOf(WorkersAiTransportError);
      expect(error.category).toBe('EMPTY_RESPONSE');
      expect(calls).toHaveLength(1);
    }
    const filtered = transportWith([sseResponse([finishEvent('content_filter'), DONE])]);
    const error = await filtered.transport.generate(REQUEST).catch(e => e);
    expect(error.message).toContain('finish_reason content_filter');
  });

  it('aborts an attempt that outlives the timeout', async () => {
    const hang = (init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
    const { calls, transport } = transportWith([hang], { ...ENV, JURYPRESS_WORKERS_AI_TIMEOUT_MS: '20' });
    const error = await transport.generate({ ...REQUEST, maxAttempts: { primary: 1, fallback: 0 } })
      .catch(e => e);
    expect(error.category).toBe('TIMEOUT');
    expect(error.message).toContain('timeout after 20ms');
    expect(calls).toHaveLength(1);
  });

  it('keeps the credential and the account identifier out of the error it raises', async () => {
    const { transport } = transportWith([errorResponse(
      400, 7003, `Could not route to /accounts/${ACCOUNT_ID}/ai with token ${API_TOKEN}`
    )]);
    const error = await transport.generate(REQUEST).catch(e => e);
    expect(error.message).not.toContain(API_TOKEN);
    expect(error.message).not.toContain(ACCOUNT_ID);
    expect(error.message).toContain('[redacted]');
  });

  it('refuses to build a request without validated credentials', async () => {
    const { calls, fetchImpl } = scriptedFetch([streamedAnswer('{"ok":true}')]);

    const missingToken = new WorkersAiTransport({ env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID }, fetchImpl });
    await expect(missingToken.generate(REQUEST)).rejects.toBeInstanceOf(LlmProviderConfigurationError);

    const badAccount = new WorkersAiTransport({
      env: { CLOUDFLARE_WORKERS_AI_API_TOKEN: API_TOKEN, CLOUDFLARE_ACCOUNT_ID: 'evil.example/x' },
      fetchImpl
    });
    await expect(badAccount.generate(REQUEST)).rejects.toThrow(/CLOUDFLARE_ACCOUNT_ID/);

    // Neither reached the network.
    expect(calls).toHaveLength(0);
  });
});

describe('metadata is read, never invented', () => {
  it('reads the counts the API reported', () => {
    expect(readWorkersAiTokenUsage({
      prompt_tokens: 19000,
      completion_tokens: 9000,
      total_tokens: 28000,
      prompt_tokens_details: { cached_tokens: 1200 }
    })).toEqual({
      inputTokens: 19000,
      outputTokens: 9000,
      thinkingTokens: null,
      totalTokens: 28000,
      cachedInputTokens: 1200
    });
  });

  it('separates the reasoning tokens from the answer tokens when the total proves they overlap', () => {
    // The chat-completion convention: completion_tokens already contains the reasoning tokens.
    // 19000 + 9000 = 28000, so the 4000 cannot be additional — the answer was 5000 tokens.
    // Stored unseparated, the parts sum to 32000 against a total of 28000, and the published
    // review's token check rejects the article.
    const usage = readWorkersAiTokenUsage({
      prompt_tokens: 19000,
      completion_tokens: 9000,
      total_tokens: 28000,
      completion_tokens_details: { reasoning_tokens: 4000 }
    });
    expect(usage).toEqual({
      inputTokens: 19000,
      outputTokens: 5000,
      thinkingTokens: 4000,
      totalTokens: 28000,
      cachedInputTokens: null
    });
    expect(usage.inputTokens! + usage.outputTokens! + usage.thinkingTokens!).toBe(usage.totalTokens);
  });

  it('leaves the counts alone when the reasoning tokens are reported separately', () => {
    // 19000 + 5000 + 4000 = 28000: the parts already add up, so there is nothing to separate.
    expect(readWorkersAiTokenUsage({
      prompt_tokens: 19000,
      completion_tokens: 5000,
      total_tokens: 28000,
      completion_tokens_details: { reasoning_tokens: 4000 }
    })).toMatchObject({ outputTokens: 5000, thinkingTokens: 4000, totalTokens: 28000 });
  });

  it('does not separate anything it cannot prove from the numbers', () => {
    // No total: whether the reasoning tokens are inside the completion count is unknowable.
    expect(readWorkersAiTokenUsage({
      prompt_tokens: 19000, completion_tokens: 9000,
      completion_tokens_details: { reasoning_tokens: 4000 }
    })).toMatchObject({ outputTokens: 9000, thinkingTokens: 4000, totalTokens: null });
    // No prompt count: same.
    expect(readWorkersAiTokenUsage({
      completion_tokens: 9000, total_tokens: 28000,
      completion_tokens_details: { reasoning_tokens: 4000 }
    })).toMatchObject({ outputTokens: 9000, thinkingTokens: 4000 });
    // More reasoning than completion: not the convention this understands, so not touched.
    expect(readWorkersAiTokenUsage({
      prompt_tokens: 100, completion_tokens: 50, total_tokens: 150,
      completion_tokens_details: { reasoning_tokens: 80 }
    })).toMatchObject({ outputTokens: 50, thinkingTokens: 80 });
    // Zero reasoning tokens: nothing to take away.
    expect(readWorkersAiTokenUsage({
      prompt_tokens: 100, completion_tokens: 50, total_tokens: 150,
      completion_tokens_details: { reasoning_tokens: 0 }
    })).toMatchObject({ outputTokens: 50, thinkingTokens: 0 });
  });

  it('keeps the completion count the API reported next to the separated one', async () => {
    const { transport } = transportWith([sseResponse([
      chunkEvent({ role: 'assistant', content: '{"ok":true}' }),
      finishEvent('stop'),
      usageEvent({
        prompt_tokens: 19000, completion_tokens: 9000, total_tokens: 28000,
        completion_tokens_details: { reasoning_tokens: 4000 }
      }),
      DONE
    ])]);
    const result = await transport.generate(REQUEST);
    expect(result.tokenUsage.outputTokens).toBe(5000);
    expect(result.tokenUsage.thinkingTokens).toBe(4000);
    expect(result.transportMetadata.completionTokensReported).toBe(9000);
  });

  it('keeps unreported token counts null rather than zero', () => {
    expect(readWorkersAiTokenUsage(undefined)).toEqual({
      inputTokens: null, outputTokens: null, thinkingTokens: null,
      totalTokens: null, cachedInputTokens: null
    });
    const partial = readWorkersAiTokenUsage({ prompt_tokens: 10, completion_tokens: 'many' });
    expect(partial.inputTokens).toBe(10);
    expect(partial.outputTokens).toBeNull();
    // No total was reported, so none is derived.
    expect(partial.totalTokens).toBeNull();
    expect(partial.thinkingTokens).toBeNull();
  });

  it('reports the served model only when the API named one', async () => {
    const unnamed = sseResponse([
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '{}' }, finish_reason: 'stop' }] })}\n\n`,
      DONE
    ]);
    const { transport } = transportWith([unnamed]);
    const result = await transport.generate(REQUEST);
    // Never backfilled with the requested identifier.
    expect(result.modelUsed).toBeNull();
    expect(result.requestedModel).toBe(MODEL);
    expect(result.tokenUsage.totalTokens).toBeNull();
  });
});

describe('request bounds', () => {
  it('uses the default timeout when none is set', () => {
    expect(resolveWorkersAiTimeoutMs({})).toBe(WORKERS_AI_DEFAULT_TIMEOUT_MS);
    expect(resolveWorkersAiTimeoutMs({ JURYPRESS_WORKERS_AI_TIMEOUT_MS: '  ' })).toBe(WORKERS_AI_DEFAULT_TIMEOUT_MS);
    expect(resolveWorkersAiTimeoutMs({ JURYPRESS_WORKERS_AI_TIMEOUT_MS: '120000' })).toBe(120000);
  });

  it('refuses a setting it cannot read instead of guessing at it', () => {
    // parseInt would read "15m" as 15 ms and "32k" as 32 tokens. A typo must not become a
    // 32-token ceiling that truncates every article, so an unreadable value is an error.
    for (const bad of ['15m', 'soon', '-5', '0', '1e6', '1_000', '900,000', '3.5']) {
      expect(() => resolveWorkersAiTimeoutMs({ JURYPRESS_WORKERS_AI_TIMEOUT_MS: bad }))
        .toThrow(/JURYPRESS_WORKERS_AI_TIMEOUT_MS must be a positive integer/);
    }
    for (const bad of ['32k', '32,000', '32_000', '3.2e4', 'lots']) {
      expect(() => resolveMaxCompletionTokens({}, { JURYPRESS_WORKERS_AI_MAX_OUTPUT_TOKENS: bad }))
        .toThrow(/JURYPRESS_WORKERS_AI_MAX_OUTPUT_TOKENS must be a positive integer/);
    }
    // Larger than a timer can hold: it would overflow and fire at once.
    expect(() => resolveWorkersAiTimeoutMs({ JURYPRESS_WORKERS_AI_TIMEOUT_MS: '3000000000' }))
      .toThrow(/no greater than 2147483647/);
  });

  it('fails before sending anything when a setting is unreadable', async () => {
    const { calls, transport } = transportWith(
      [streamedAnswer('{"ok":true}')],
      { ...ENV, JURYPRESS_WORKERS_AI_MAX_OUTPUT_TOKENS: '32k' }
    );
    const error = await transport.generate(REQUEST).catch(e => e);
    expect(error).toBeInstanceOf(WorkersAiTransportError);
    expect(error.category).toBe('INVALID_CONFIGURATION');
    expect(error.attemptCount).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it('never lets an answer-sized bound starve the reasoning that precedes the answer', () => {
    // On this API the ceiling pays for reasoning too. A mapping pass that asks for 4,096
    // tokens would otherwise get a model that thinks for 4,096 tokens and answers nothing.
    expect(resolveMaxCompletionTokens({}, {})).toBe(WORKERS_AI_DEFAULT_MAX_OUTPUT_TOKENS);
    expect(resolveMaxCompletionTokens({ maxOutputTokens: 4096 }, {})).toBe(WORKERS_AI_DEFAULT_MAX_OUTPUT_TOKENS);
    // A caller that asks for more than the default gets what it asked for.
    expect(resolveMaxCompletionTokens({ maxOutputTokens: 48000 }, {})).toBe(48000);
  });

  it('treats the operator ceiling as a ceiling no caller can exceed', () => {
    // It is the one way to keep a request inside a model's output limit.
    const env = { JURYPRESS_WORKERS_AI_MAX_OUTPUT_TOKENS: '16000' };
    expect(resolveMaxCompletionTokens({}, env)).toBe(16000);
    expect(resolveMaxCompletionTokens({ maxOutputTokens: 4096 }, env)).toBe(16000);
    expect(resolveMaxCompletionTokens({ maxOutputTokens: 48000 }, env)).toBe(16000);
  });

  it('streams unless explicitly told not to', () => {
    expect(resolveWorkersAiStreaming({})).toBe(true);
    expect(resolveWorkersAiStreaming({ JURYPRESS_WORKERS_AI_STREAM: '' })).toBe(true);
    expect(resolveWorkersAiStreaming({ JURYPRESS_WORKERS_AI_STREAM: 'true' })).toBe(true);
    expect(resolveWorkersAiStreaming({ JURYPRESS_WORKERS_AI_STREAM: 'false' })).toBe(false);
    expect(resolveWorkersAiStreaming({ JURYPRESS_WORKERS_AI_STREAM: '0' })).toBe(false);
    expect(resolveWorkersAiStreaming({ JURYPRESS_WORKERS_AI_STREAM: 'OFF' })).toBe(false);
  });
});

/** An SSE body that delivers `events` and then stays open until the request is aborted. */
function openEndedResponse(events: string[], headers: Record<string, string> = { 'content-type': 'text/event-stream' }) {
  return (init: RequestInit): Promise<Response> => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(events.join('')));
        init.signal?.addEventListener('abort', () => {
          try { controller.error(new DOMException('aborted', 'AbortError')); } catch { /* already closed */ }
        });
      }
    });
    return Promise.resolve(new Response(stream, { status: 200, headers }));
  };
}

/** An SSE body that delivers `events` and then fails the read, as a reset connection does. */
function resetAfter(events: string[]): Response {
  let sent = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(new TextEncoder().encode(events.join('')));
        return;
      }
      controller.error(new TypeError('terminated'));
    }
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const ANSWER = '{"judges":[{"name":"A"}]}';
const answerEvents = (finishReason = 'stop') => [
  chunkEvent({ content: '{"judges":[{"na' }),
  chunkEvent({ content: 'me":"A"}]}' }),
  finishEvent(finishReason)
];
const USAGE = usageEvent({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });

describe('a fragment is never returned as a response', () => {
  const partial = chunkEvent({ content: '{"judges":[{"name":"A"}' });

  it('fails a stream the server ended without a finish reason, and does not ask again', async () => {
    // The end-of-stream marker is not proof of a whole answer: a server can close a stream it
    // gave up on as politely as one it finished. And a server that ends every stream this way
    // would end the next one this way too, so the attempts are not spent finding that out.
    const { calls, transport } = transportWith([sseResponse([partial, DONE]), streamedAnswer(ANSWER)]);
    const error = await transport.generate(REQUEST).catch(e => e);

    expect(error).toBeInstanceOf(WorkersAiTransportError);
    expect(error.category).toBe('STREAM_ENDED_WITHOUT_FINISH_REASON');
    expect(error.message).toContain('JURYPRESS_WORKERS_AI_STREAM=false');
    expect(calls).toHaveLength(1);
  });

  it('fails a stream that reports an error in any of the shapes a server might use', async () => {
    const shapes = [
      `data: ${JSON.stringify({ object: 'error', message: 'engine died', code: 500 })}\n\n`,
      `event: error\ndata: ${JSON.stringify({ message: 'upstream timeout' })}\n\n`,
      'event: error\ndata: upstream timeout\n\n',
      `data: ${JSON.stringify({ errors: [{ code: 3040, message: 'Capacity temporarily exceeded' }] })}\n\n`,
      `data: ${JSON.stringify({ success: false })}\n\n`
    ];
    for (const shape of shapes) {
      const { calls, transport } = transportWith([sseResponse([partial, shape, DONE]), streamedAnswer(ANSWER)]);
      const result = await transport.generate(REQUEST);
      // The fragment was discarded and the provider asked again — a provider-side failure.
      expect(calls).toHaveLength(2);
      expect(result.rawResponse).toBe(ANSWER);
      expect(result.attemptCount).toBe(2);
    }
  });

  it('fails a stream whose finish reason says the generation failed', async () => {
    for (const reason of ['error', 'ERROR', 'failed', 'cancelled', 'aborted', 'timeout']) {
      const { calls, transport } = transportWith([sseResponse([partial, finishEvent(reason), DONE]), streamedAnswer(ANSWER)]);
      const result = await transport.generate(REQUEST);
      expect(calls).toHaveLength(2);
      expect(result.rawResponse).toBe(ANSWER);
    }
    const always = transportWith([() => Promise.resolve(sseResponse([partial, finishEvent('error'), DONE]))]);
    const error = await always.transport.generate({ ...REQUEST, maxAttempts: { primary: 2, fallback: 0 } }).catch(e => e);
    expect(error.category).toBe('PROVIDER_ERROR_IN_RESPONSE');
    expect(error.attemptCount).toBe(2);
  });

  it('applies the same rule to a buffered body', () => {
    const failed = readWorkersAiCompletionBody(JSON.stringify({
      choices: [{ message: { content: '{"judges":[' }, finish_reason: 'error' }]
    }));
    expect(failed.complete).toBe(false);
    expect(failed.apiError).not.toBeNull();
  });

  it('does not let a finish reason redeem a stream that already reported an error', async () => {
    const mixed = sseResponse([
      partial,
      `data: ${JSON.stringify({ error: { message: 'shard lost' } })}\n\n`,
      finishEvent('stop'),
      DONE
    ]);
    const { calls, transport } = transportWith([mixed, streamedAnswer(ANSWER)]);
    await transport.generate(REQUEST);
    expect(calls).toHaveLength(2);

    // And the reader itself never calls such a stream whole, for an error or an unreadable event.
    for (const fault of [`data: ${JSON.stringify({ error: { message: 'shard lost' } })}\n\n`, 'data: {not json\n\n']) {
      const accumulator = new WorkersAiStreamAccumulator();
      for (const event of [partial, fault, finishEvent('stop'), DONE]) accumulator.push(event);
      expect(accumulator.answered).toBe(false);
      expect(accumulator.finish().complete).toBe(false);
    }
  });

  it('times out a body that stops arriving before the model finished', async () => {
    const { calls, transport } = transportWith(
      [openEndedResponse([partial])],
      { ...ENV, JURYPRESS_WORKERS_AI_TIMEOUT_MS: '30' }
    );
    const error = await transport.generate({ ...REQUEST, maxAttempts: { primary: 1, fallback: 0 } }).catch(e => e);
    expect(error.category).toBe('TIMEOUT');
    expect(calls).toHaveLength(1);
  });

  it('treats a success status with no body as a protocol failure', async () => {
    const empty = new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    const { transport } = transportWith([empty]);
    const error = await transport.generate({ ...REQUEST, maxAttempts: { primary: 1, fallback: 0 } }).catch(e => e);
    expect(error.category).toBe('RESPONSE_PROTOCOL_ERROR');
  });
});

describe('a response that was obtained is never thrown away', () => {
  // Each of these is a connection misbehaving AFTER the model reported its finish reason. The
  // answer is whole; discarding it would call the model again for a response already in hand.

  it('stops reading at the end-of-stream marker even if the server keeps the connection open', async () => {
    const { calls, transport } = transportWith(
      [openEndedResponse([...answerEvents(), USAGE, DONE])],
      { ...ENV, JURYPRESS_WORKERS_AI_TIMEOUT_MS: '5000' }
    );
    const startedAt = Date.now();
    const result = await transport.generate(REQUEST);

    expect(result.rawResponse).toBe(ANSWER);
    expect(result.tokenUsage.totalTokens).toBe(15);
    expect(calls).toHaveLength(1);
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });

  it('waits only a grace period for the trailer when the marker never comes', async () => {
    const { calls, fetchImpl } = scriptedFetch([openEndedResponse(answerEvents())]);
    const transport = new WorkersAiTransport({
      env: { ...ENV, JURYPRESS_WORKERS_AI_TIMEOUT_MS: '5000' }, fetchImpl, postAnswerGraceMs: 25
    });
    const startedAt = Date.now();
    const result = await transport.generate(REQUEST);

    expect(result.rawResponse).toBe(ANSWER);
    expect(result.transportMetadata.finishReason).toBe('stop');
    expect(calls).toHaveLength(1);
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });

  it('keeps the answer when the attempt times out after the model finished', async () => {
    const { calls, fetchImpl } = scriptedFetch([openEndedResponse(answerEvents())]);
    const transport = new WorkersAiTransport({
      env: { ...ENV, JURYPRESS_WORKERS_AI_TIMEOUT_MS: '30' }, fetchImpl, postAnswerGraceMs: 60_000
    });
    const result = await transport.generate(REQUEST);
    expect(result.rawResponse).toBe(ANSWER);
    expect(calls).toHaveLength(1);
  });

  it('keeps the answer when the connection is reset before the marker', async () => {
    const { calls, transport } = transportWith([resetAfter(answerEvents()), streamedAnswer('{"second":true}')]);
    const result = await transport.generate(REQUEST);

    expect(result.rawResponse).toBe(ANSWER);
    expect(result.attemptCount).toBe(1);
    // The tally was lost with the connection, and is reported as unknown rather than invented.
    expect(result.tokenUsage.totalTokens).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('keeps the answer when the stream ends inside the trailing usage event', async () => {
    const truncatedTrailer = USAGE.slice(0, 40);
    const { calls, transport } = transportWith([sseResponse([...answerEvents(), truncatedTrailer]), streamedAnswer('{"second":true}')]);
    const result = await transport.generate(REQUEST);
    expect(result.rawResponse).toBe(ANSWER);
    expect(calls).toHaveLength(1);
  });

  it('ignores whatever follows the finish reason except the usage tally', async () => {
    const noisy = sseResponse([
      ...answerEvents(),
      'data: {not json\n\n',
      `data: ${JSON.stringify({ error: { message: 'late complaint' } })}\n\n`,
      chunkEvent({ content: 'LATE' }),
      USAGE,
      DONE
    ]);
    const { calls, transport } = transportWith([noisy]);
    const result = await transport.generate(REQUEST);
    expect(result.rawResponse).toBe(ANSWER);
    expect(result.tokenUsage.totalTokens).toBe(15);
    expect(calls).toHaveLength(1);
  });

  it('still discards a connection that is reset before the model finished', async () => {
    const { calls, transport } = transportWith([
      resetAfter([chunkEvent({ content: '{"judges":[' })]),
      streamedAnswer(ANSWER)
    ]);
    const result = await transport.generate(REQUEST);
    expect(result.rawResponse).toBe(ANSWER);
    expect(result.attemptCount).toBe(2);
    expect(calls).toHaveLength(2);
  });
});

describe('the body decides its own framing', () => {
  const events = [...answerEvents(), USAGE, DONE];
  const sseWith = (headers: Record<string, string>) =>
    new Response(new TextEncoder().encode(events.join('')), { status: 200, headers });

  it('reads an event stream whatever the Content-Type header says', async () => {
    // A proxy can relabel or drop the header on a perfectly good stream. Rejecting it would
    // discard a complete answer and ask for another.
    for (const headers of [{ 'content-type': 'Text/Event-Stream; charset=utf-8' }, { 'content-type': 'text/plain' }, {}]) {
      const { calls, transport } = transportWith([sseWith(headers as Record<string, string>)]);
      const result = await transport.generate(REQUEST);
      expect(result.rawResponse).toBe(ANSWER);
      expect(result.transportMetadata.streamed).toBe(true);
      expect(calls).toHaveLength(1);
    }
  });

  it('reads a JSON document as one even when it is labelled as a stream', async () => {
    const mislabelled = new Response(
      `\n  ${JSON.stringify({ model: MODEL, choices: [{ message: { content: ANSWER }, finish_reason: 'stop' }] })}`,
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    );
    const { transport } = transportWith([mislabelled]);
    const result = await transport.generate(REQUEST);
    expect(result.rawResponse).toBe(ANSWER);
    expect(result.transportMetadata.streamed).toBe(false);
  });

  it('ignores an event with an empty data field, as the SSE specification requires', () => {
    const accumulator = new WorkersAiStreamAccumulator();
    accumulator.push('data:\n\n');
    accumulator.push('data: \n\n');
    for (const event of events) accumulator.push(event);
    expect(accumulator.finish()).toMatchObject({ content: ANSWER, complete: true, ended: true, malformed: false });
  });

  it('never follows a redirect', async () => {
    const { calls, transport } = transportWith([streamedAnswer(ANSWER)]);
    await transport.generate(REQUEST);
    expect(calls[0].init.redirect).toBe('error');
  });
});

describe('nothing the provider sends can smuggle a secret or a log line into the error', () => {
  it('redacts the account identifier whatever case the API echoes it in', async () => {
    const upper = ACCOUNT_ID.toUpperCase();
    const { calls, transport } = transportWith(
      [errorResponse(404, 7003, `Could not route to /client/v4/accounts/${ACCOUNT_ID}/ai, also ${upper}`)],
      { ...ENV, CLOUDFLARE_ACCOUNT_ID: upper }
    );
    const error = await transport.generate(REQUEST).catch(e => e);

    // The URL is built from the canonical lower-case form.
    expect(calls[0].url).toContain(`/accounts/${ACCOUNT_ID}/`);
    expect(error.message.toLowerCase()).not.toContain(ACCOUNT_ID);
    expect(error.message).toContain('[redacted]');
  });

  it('prints an error code only when it looks like one', async () => {
    const hostile = [
      `${API_TOKEN}`,
      'E1\n::warning::forged annotation',
      'x'.repeat(200)
    ];
    for (const code of hostile) {
      const { transport } = transportWith([jsonResponse(400, { error: { code, message: 'bad request' } })]);
      const error = await transport.generate(REQUEST).catch(e => e);
      expect(error.message).not.toContain(API_TOKEN);
      expect(error.message).not.toContain('\n');
      expect(error.message).not.toContain('::warning::');
      expect(error.message).not.toContain('code ');
    }
    const plain = transportWith([jsonResponse(400, { error: { code: 'model_not_found', message: 'nope' } })]);
    const error = await plain.transport.generate(REQUEST).catch(e => e);
    expect(error.message).toContain('code model_not_found');
  });

  it('collapses a multi-line provider message onto one line', async () => {
    const { transport } = transportWith([errorResponse(400, 8000, 'first line\n::error::second line')]);
    const error = await transport.generate(REQUEST).catch(e => e);
    expect(error.message).not.toContain('\n');
  });

  it('reports an HTTP status only when the status was the failure', async () => {
    // A cut stream arrived under a 200. Callers that summarise failures by status would file
    // it as "HTTP 200", so the status is left unset and the category speaks instead.
    const cut = transportWith([() => Promise.resolve(sseResponse([chunkEvent({ content: 'partial' })]))]);
    const cutError = await cut.transport.generate({ ...REQUEST, maxAttempts: { primary: 1, fallback: 0 } }).catch(e => e);
    expect(cutError.category).toBe('STREAM_INTERRUPTED');
    expect(cutError.status).toBeUndefined();

    const denied = transportWith([errorResponse(403, 5018, 'Account not allowed')]);
    const deniedError = await denied.transport.generate(REQUEST).catch(e => e);
    expect(deniedError.status).toBe(403);
  });
});
