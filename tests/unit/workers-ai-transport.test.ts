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

  it('does not unwrap a code fence, and records that there was one', async () => {
    // Strict parsing is identical for every provider on purpose: forgiving a fence here would
    // hide a difference in output discipline rather than measure it.
    const fenced = '```json\n{"ok":true}\n```';
    const { calls, transport } = transportWith([streamedAnswer(fenced)]);
    const result = await transport.generate(REQUEST);

    expect(result.rawResponse).toBe(fenced);
    expect(result.parsed).toBeNull();
    expect(result.transportMetadata.fencedJsonDetected).toBe(true);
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

  it('retries a response that finished normally but said nothing', async () => {
    const empty = sseResponse([chunkEvent({ content: '' }), finishEvent('stop'), DONE]);
    const { calls, transport } = transportWith([empty, streamedAnswer('{"ok":true}')]);
    const result = await transport.generate(REQUEST);
    expect(calls).toHaveLength(2);
    expect(result.attemptCount).toBe(2);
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
      prompt_tokens_details: { cached_tokens: 1200 },
      completion_tokens_details: { reasoning_tokens: 4000 }
    })).toEqual({
      inputTokens: 19000,
      outputTokens: 9000,
      thinkingTokens: 4000,
      totalTokens: 28000,
      cachedInputTokens: 1200
    });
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
  it('falls back to the default timeout for absent or nonsensical values', () => {
    expect(resolveWorkersAiTimeoutMs({})).toBe(WORKERS_AI_DEFAULT_TIMEOUT_MS);
    expect(resolveWorkersAiTimeoutMs({ JURYPRESS_WORKERS_AI_TIMEOUT_MS: 'soon' })).toBe(WORKERS_AI_DEFAULT_TIMEOUT_MS);
    expect(resolveWorkersAiTimeoutMs({ JURYPRESS_WORKERS_AI_TIMEOUT_MS: '-5' })).toBe(WORKERS_AI_DEFAULT_TIMEOUT_MS);
    expect(resolveWorkersAiTimeoutMs({ JURYPRESS_WORKERS_AI_TIMEOUT_MS: '120000' })).toBe(120000);
  });

  it('never lets an answer-sized bound starve the reasoning that precedes the answer', () => {
    // On this API the ceiling pays for reasoning too. A mapping pass that asks for 4,096
    // tokens would otherwise get a model that thinks for 4,096 tokens and answers nothing.
    expect(resolveMaxCompletionTokens({}, {})).toBe(WORKERS_AI_DEFAULT_MAX_OUTPUT_TOKENS);
    expect(resolveMaxCompletionTokens({ maxOutputTokens: 4096 }, {})).toBe(WORKERS_AI_DEFAULT_MAX_OUTPUT_TOKENS);
    // A caller that asks for more than the ceiling gets what it asked for.
    expect(resolveMaxCompletionTokens({ maxOutputTokens: 48000 }, {})).toBe(48000);
    // And the ceiling itself is an operator setting, not a constant.
    expect(resolveMaxCompletionTokens({}, { JURYPRESS_WORKERS_AI_MAX_OUTPUT_TOKENS: '16000' })).toBe(16000);
    expect(resolveMaxCompletionTokens({}, { JURYPRESS_WORKERS_AI_MAX_OUTPUT_TOKENS: 'lots' }))
      .toBe(WORKERS_AI_DEFAULT_MAX_OUTPUT_TOKENS);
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
