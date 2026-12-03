import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createEditorialFixture } from '../fixtures/refined-review';
import { generateAndPersist, validateAndPersist } from '../../src/lib/generation/pipeline';
import { buildReviewFromRecord } from '../../src/lib/generation/build-review';
import { assertNoSecrets, readRecord, recordsDir } from '../../src/lib/generation/record-store';
import { mapEvidence } from '../../src/lib/evaluation/evidence-mapper';
import { Evaluator } from '../../src/lib/evaluation/evaluator';
import {
  WORKERS_AI_WRAPPER_SYSTEM_PROMPT,
  WorkersAiTransport
} from '../../src/lib/evaluation/workers-ai-transport';

/**
 * The Workers AI provider through the real generation pipeline, with only the network faked.
 *
 * Unlike the Claude flow suite, the transport here is the production one: the fake sits at
 * `fetch`, so the request the pipeline actually builds, the stream reader, response-first
 * persistence and the record envelope are all the code that runs in a workflow.
 */

const MODEL = '@cf/zai-org/glm-5.3';
const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const API_TOKEN = 'cf-workers-ai-token-value-1234567890';
const RUN_KEY = 'season-2-2026-12-03-daily';

const CANDIDATE = {
  name: 'Refined Product',
  canonicalUrl: 'https://github.com/example/refined-product',
  sourceUrl: 'https://github.com/example/refined-product',
  source: 'github',
  sourceId: 'refined-product-id',
  sourceRank: 1,
  popularityValue: 10,
  popularityUnit: 'stars',
  collectedAt: '2026-12-03T00:00:00.000Z',
  metadata: {}
};

function sseAnswer(text: string, finishReason = 'stop'): Response {
  const pieces = text.match(/[\s\S]{1,400}/g) ?? [];
  const event = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
  const body = [
    ...pieces.map(piece => event({
      id: 'chatcmpl-flow', model: MODEL,
      choices: [{ index: 0, delta: { content: piece }, finish_reason: null }]
    })),
    event({ id: 'chatcmpl-flow', model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] }),
    event({
      id: 'chatcmpl-flow', model: MODEL, choices: [],
      usage: {
        prompt_tokens: 19000, completion_tokens: 9000, total_tokens: 28000,
        completion_tokens_details: { reasoning_tokens: 4000 }
      }
    }),
    'data: [DONE]\n\n'
  ].join('');
  // Delivered in uneven byte chunks so multi-byte characters and events both get split.
  const bytes = new TextEncoder().encode(body);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 1021) controller.enqueue(bytes.slice(i, i + 1021));
      controller.close();
    }
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('Workers AI provider — response-first persistence', () => {
  let contentRoot: string;
  let fixture: ReturnType<typeof createEditorialFixture>;
  let requests: Array<{ url: string; body: any }>;

  beforeEach(() => {
    contentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jurypress-workers-ai-flow-'));
    fs.mkdirSync(recordsDir(contentRoot), { recursive: true });
    fixture = createEditorialFixture();
    requests = [];
    process.env.JURYPRESS_GENERATION_MODEL = MODEL;
    process.env.JURYPRESS_DATA_MODE = 'production';
    process.env.JURYPRESS_CONTENT_ROOT = contentRoot;
  });

  afterEach(() => {
    fs.rmSync(contentRoot, { recursive: true, force: true });
    delete process.env.JURYPRESS_GENERATION_MODEL;
    delete process.env.JURYPRESS_DATA_MODE;
    delete process.env.JURYPRESS_CONTENT_ROOT;
  });

  function transportAnswering(responses: Array<() => Response>) {
    return new WorkersAiTransport({
      env: {
        NODE_ENV: 'test',
        CLOUDFLARE_WORKERS_AI_API_TOKEN: API_TOKEN,
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID
      },
      fetchImpl: async (url, init) => {
        requests.push({ url, body: JSON.parse(String(init.body)) });
        return responses[Math.min(requests.length - 1, responses.length - 1)]();
      }
    });
  }

  function generate(transport: WorkersAiTransport) {
    return generateAndPersist({
      contentRoot,
      runKey: RUN_KEY,
      candidate: CANDIDATE as any,
      evidences: fixture.context.evidences as any,
      slug: 'editorial-product',
      promptVersion: '4.4.0',
      evaluator: new Evaluator({ transport })
    });
  }

  it('persists the response verbatim, with provenance that names Workers AI', async () => {
    const body = JSON.stringify(fixture.generatedOutput);
    const { record } = await generate(transportAnswering([() => sseAnswer(body)]));
    const stored = readRecord(contentRoot, RUN_KEY)!;

    // Verbatim: what the model streamed is what is on disk, byte for byte.
    expect(stored.generation.rawResponse).toBe(body);
    expect(stored.generation.status).toBe('succeeded');

    expect(stored.generation.provider?.name).toBe('cloudflare-workers-ai');
    expect(stored.generation.provider?.requestedModel).toBe(MODEL);
    expect(stored.generation.provider?.modelUsed).toBe(MODEL);
    expect(stored.generation.provider?.authenticationMode).toBe('api_token');
    expect(stored.generation.provider?.engineVersion).toBe('workers-ai-transport-v1');
    // The record states what the stored text actually is rather than leaving it to be assumed.
    expect(stored.generation.provider?.responseCapture).toEqual({
      type: 'api_message_content_text', verbatim: true, providerExecutionLogStored: false
    });
    expect(stored.generation.provider?.transportMetadata).toMatchObject({
      streamed: true, finishReason: 'stop', structuralRecovery: null
    });
    // Not Gemini's: the revision says a model wrote it without claiming which one did not.
    expect(stored.editorial.revisions[0].source).toBe('model');
    expect(record.generation.usage.totalTokens).toBe(28000);
    expect(record.generation.usage.thinkingTokens).toBe(4000);
  });

  it('sends the production editorial prompt, unchanged, behind the wrapper', async () => {
    await generate(transportAnswering([() => sseAnswer(JSON.stringify(fixture.generatedOutput))]));

    expect(requests).toHaveLength(1);
    const { url, body } = requests[0];
    expect(url).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/ai/v1/chat/completions`);
    expect(body.model).toBe(MODEL);
    // The editorial request pins the thinking budget high.
    expect(body.reasoning_effort).toBe('high');
    expect(body.messages[0]).toEqual({ role: 'system', content: WORKERS_AI_WRAPPER_SYSTEM_PROMPT });
    // The prompt reaching the provider is the production editorial prompt, not a variant.
    expect(body.messages[1].content).toContain('JuryPress');
    expect(body.messages[1].content).toContain('=== REQUIRED OUTPUT SCHEMA (JSON Schema) ===');
    expect(body).not.toHaveProperty('response_format');
    expect(body).not.toHaveProperty('tools');
  });

  it('never writes the credential or the account identifier into the record', async () => {
    await generate(transportAnswering([() => sseAnswer(JSON.stringify(fixture.generatedOutput))]));
    const onDisk = fs.readFileSync(path.join(recordsDir(contentRoot), `${RUN_KEY}.json`), 'utf8');
    expect(onDisk).not.toContain(API_TOKEN);
    expect(onDisk).not.toContain(ACCOUNT_ID);
  });

  it('stores an unparseable response instead of throwing it away', async () => {
    // Under Gemini this is a quality failure on a green run. It must stay one: a response that
    // arrived is a result, and losing it would be the exact failure response-first prevents.
    const junk = 'I am sorry, I cannot produce that document.';
    await generate(transportAnswering([() => sseAnswer(junk)]));
    const stored = readRecord(contentRoot, RUN_KEY)!;

    expect(stored.generation.rawResponse).toBe(junk);
    expect(stored.generation.originalContent).toBeNull();
    expect(stored.generation.status).toBe('succeeded');
    // Exactly one request. A defective response never triggered a second.
    expect(requests).toHaveLength(1);
  });

  it('judges a fenced article as the article it is, and stores the fence it arrived in', async () => {
    // What happened in production on 2026-12-03: a complete, pretty-printed document between
    // a ```json line and a closing fence. It was excluded as unparseable on a green run, and
    // every later run would have been too.
    const fenced = '```json\n' + JSON.stringify(fixture.generatedOutput, null, 2) + '\n```';
    await generate(transportAnswering([() => sseAnswer(fenced)]));
    const stored = readRecord(contentRoot, RUN_KEY)!;

    // Verbatim still means verbatim: the wrapper is on disk, exactly as the model sent it.
    expect(stored.generation.rawResponse).toBe(fenced);
    // The document inside is the record's original content, not null.
    expect(stored.generation.originalContent).toEqual(fixture.generatedOutput);
    expect(stored.editorial.currentContent).toEqual(fixture.generatedOutput);
    // And the record says how it was read.
    expect(stored.generation.provider?.transportMetadata).toMatchObject({
      fencedJsonDetected: true, fenceUnwrapped: true, structuralRecovery: null
    });
    expect(requests).toHaveLength(1);

    // The validator now judges the article. Whatever it decides, it decides on the content —
    // the same verdict the identical document gets without a fence.
    const judge = (runKey: string) => {
      validateAndPersist({ contentRoot, recordId: runKey, evidences: fixture.context.evidences as any });
      const record = readRecord(contentRoot, runKey)!;
      return { status: record.quality.status, errors: record.quality.errors.map(e => e.code).sort() };
    };
    const fencedVerdict = judge(RUN_KEY);
    expect(fencedVerdict.errors).not.toContain('RESPONSE_PARSE_FAILED');

    const plainRunKey = 'season-2-2026-12-04-daily';
    await generateAndPersist({
      contentRoot,
      runKey: plainRunKey,
      candidate: CANDIDATE as any,
      evidences: fixture.context.evidences as any,
      slug: 'editorial-product-plain',
      promptVersion: '4.4.0',
      evaluator: new Evaluator({
        transport: transportAnswering([() => sseAnswer(JSON.stringify(fixture.generatedOutput))])
      })
    });
    expect(readRecord(contentRoot, plainRunKey)!.generation.provider?.transportMetadata)
      .toMatchObject({ fencedJsonDetected: false, fenceUnwrapped: false });
    expect(fencedVerdict).toEqual(judge(plainRunKey));
  });

  it('still excludes a fenced document that arrives with prose around it', async () => {
    // Taking the document out of this answer would mean discarding text the model wrote. It
    // stays what it was before: stored, unparsed, and a quality failure on a green run.
    const wrapped = 'Here is the review you asked for.\n```json\n'
      + JSON.stringify(fixture.generatedOutput) + '\n```';
    await generate(transportAnswering([() => sseAnswer(wrapped)]));
    const stored = readRecord(contentRoot, RUN_KEY)!;

    expect(stored.generation.rawResponse).toBe(wrapped);
    expect(stored.generation.originalContent).toBeNull();
    expect(stored.generation.provider?.transportMetadata).toMatchObject({
      fencedJsonDetected: true, fenceUnwrapped: false
    });

    validateAndPersist({ contentRoot, recordId: RUN_KEY, evidences: fixture.context.evidences as any });
    const judged = readRecord(contentRoot, RUN_KEY)!;
    expect(judged.quality.status).toBe('failed');
    expect(judged.quality.errors.map(e => e.code)).toEqual(['RESPONSE_PARSE_FAILED']);
  });

  describe('a record that can be published', () => {
    // The review schema states the generation call in Gemini's terms — which credential route
    // answered, and that thinking was pinned HIGH. A single-credential provider's record says
    // neither, on purpose, and until the builder translated the two values every such article
    // was excluded as PUBLISHED_CONTENT_NOT_BUILDABLE the moment it parsed.
    const build = (record: any) => buildReviewFromRecord({
      record,
      collectionResult: fixture.context as any,
      seasonConfig: { season: 2 },
      date: new Date('2026-12-03T00:00:00.000Z')
    });

    async function generatedRecord() {
      await generate(transportAnswering([() => sseAnswer(JSON.stringify(fixture.generatedOutput))]));
      return readRecord(contentRoot, RUN_KEY)!;
    }

    it('builds a review from a Workers AI record, and leaves the record saying what it said', async () => {
      const record = await generatedRecord();
      // The record keeps the provider-neutral truth.
      expect(record.generation.route?.successfulRoute).toBeNull();
      expect(record.generation.route?.thinkingLevel).toBe('high');

      const review = build(record);
      expect(review.model).toBe(MODEL);
      expect(review.generation_route).toEqual({
        successful_route: 'primary', failover_used: false,
        primary_attempts: 1, fallback_attempts: 0, total_attempts: 1
      });
      expect(review.generation_metadata.thinking_level).toBe('HIGH');
      expect(review.generation_metadata.successful_route).toBe('primary');
      // The stream reported 9000 completion tokens of which 4000 were reasoning. Published
      // unseparated, the parts would exceed the total and the review would not build at all.
      expect(review.generation_metadata.token_usage).toEqual({
        input_tokens: 19000, output_tokens: 5000, thinking_tokens: 4000,
        total_tokens: 28000, cached_input_tokens: null
      });

      // Building is read-only: nothing was written back onto the record.
      const after = readRecord(contentRoot, RUN_KEY)!;
      expect(after.generation.route?.successfulRoute).toBeNull();
      expect(after.generation.route?.thinkingLevel).toBe('high');
    });

    it('lets the validator reach a verdict on the article instead of on its provenance', async () => {
      await generatedRecord();
      validateAndPersist({
        contentRoot,
        recordId: RUN_KEY,
        evidences: fixture.context.evidences as any,
        buildPublishedContent: content => {
          buildReviewFromRecord({
            record: readRecord(contentRoot, RUN_KEY)!,
            collectionResult: fixture.context as any,
            seasonConfig: { season: 2 },
            date: new Date('2026-12-03T00:00:00.000Z'),
            content
          });
        }
      });
      const judged = readRecord(contentRoot, RUN_KEY)!;
      expect(judged.quality.errors.map(e => e.code)).not.toContain('PUBLISHED_CONTENT_NOT_BUILDABLE');
      expect(judged.quality.status).toBe('passed');
    });

    it('builds a review from a Claude record the same way', async () => {
      const record: any = structuredClone(await generatedRecord());
      record.generation.provider.name = 'anthropic-claude-code';
      const review = build(record);
      expect(review.generation_route.successful_route).toBe('primary');
      expect(review.generation_metadata.thinking_level).toBe('HIGH');
    });

    it('does not translate a thinking level below the pinned one', async () => {
      // "Pinned HIGH" is a gate, not a label. A generation that ran lower must not publish,
      // whichever provider ran it.
      // Only the exact neutral spelling is translated; anything else is not this code's value.
      for (const level of ['low', 'medium', 'LOW', 'High', null]) {
        const record: any = structuredClone(await generatedRecord());
        record.generation.route.thinkingLevel = level;
        expect(() => build(record), String(level)).toThrow();
        fs.rmSync(path.join(recordsDir(contentRoot), `${RUN_KEY}.json`));
      }
    });

    it('does not invent a route for Gemini, which has two and must say which one answered', async () => {
      const record: any = structuredClone(await generatedRecord());
      record.generation.provider.name = 'gemini';
      record.generation.route.thinkingLevel = 'HIGH';
      expect(() => build(record)).toThrow();

      // With a route, the same Gemini record builds — so the refusal above is about the route.
      record.generation.route.successfulRoute = 'fallback';
      expect(build(record).generation_route.successful_route).toBe('fallback');

      // A record with no provider block predates provider selection and is Gemini's too.
      delete record.generation.provider;
      record.generation.route.successfulRoute = null;
      expect(() => build(record)).toThrow();
    });

    it('does not translate the neutral level for Gemini either', async () => {
      const record: any = structuredClone(await generatedRecord());
      record.generation.provider.name = 'gemini';
      record.generation.route.successfulRoute = 'primary';
      // `high` is not Gemini's spelling. A Gemini record carrying it is a record something
      // went wrong with, and the schema is what notices.
      expect(() => build(record)).toThrow();
    });
  });

  it('writes no record at all when no response was obtained', async () => {
    const unavailable = () => new Response(
      JSON.stringify({ success: false, errors: [{ code: 5028, message: 'Model deprecated' }] }),
      { status: 410, headers: { 'content-type': 'application/json' } }
    );
    await expect(generate(transportAnswering([unavailable]))).rejects.toThrow(/MODEL_DEPRECATED/);
    // Nothing half-written: a transport failure leaves the run resumable, not corrupted.
    expect(readRecord(contentRoot, RUN_KEY)).toBeNull();
    // And a retired model is not asked twice.
    expect(requests).toHaveLength(1);
  });

  it('writes no record from a stream that was cut mid-answer', async () => {
    const cut = () => {
      const event = `data: ${JSON.stringify({
        model: MODEL, choices: [{ index: 0, delta: { content: '{"article":{"headline":"par' }, finish_reason: null }]
      })}\n\n`;
      return new Response(event, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    await expect(generate(transportAnswering([cut]))).rejects.toThrow(/STREAM_INTERRUPTED/);
    // A fragment is not a response, so it is never persisted as one.
    expect(readRecord(contentRoot, RUN_KEY)).toBeNull();
    expect(requests).toHaveLength(3);
  });

  it('pins the evaluator to Workers AI for the life of the run', async () => {
    const transport = transportAnswering([() => sseAnswer(JSON.stringify(fixture.generatedOutput))]);
    const evaluator = new Evaluator({ transport });
    expect(evaluator.getProvider()).toBe('cloudflare-workers-ai');

    // Changing the environment mid-run cannot move an already-constructed evaluator.
    process.env.JURYPRESS_LLM_PROVIDER = 'gemini';
    try {
      expect(evaluator.getProvider()).toBe('cloudflare-workers-ai');
      await evaluator.generateRaw(CANDIDATE as any, fixture.context.evidences as any, {
        promptVersion: '4.4.0'
      });
      expect(requests).toHaveLength(1);
    } finally {
      delete process.env.JURYPRESS_LLM_PROVIDER;
    }
  });
});

describe('Workers AI provider — evidence mapping keeps the category the transport assigned', () => {
  // The mapper summarises failures with a helper written for Gemini, which sorts by HTTP status
  // and by substrings of the message. Fed a Workers AI error it filed a cut stream as
  // "HTTP_200" and a provider message containing "too high" as an editorial failure — and that
  // string is written to the record.
  const fixture = createEditorialFixture();

  beforeEach(() => {
    process.env.CLOUDFLARE_WORKERS_AI_API_TOKEN = API_TOKEN;
    process.env.CLOUDFLARE_ACCOUNT_ID = ACCOUNT_ID;
  });
  afterEach(() => {
    delete process.env.CLOUDFLARE_WORKERS_AI_API_TOKEN;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
  });

  function mapWith(respond: () => Response) {
    let requestCount = 0;
    const transport = new WorkersAiTransport({
      env: { NODE_ENV: 'test', CLOUDFLARE_WORKERS_AI_API_TOKEN: API_TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID },
      fetchImpl: async () => { requestCount += 1; return respond(); }
    });
    return mapEvidence({
      content: fixture.generatedOutput,
      articleHash: 'a'.repeat(64),
      evidences: fixture.context.evidences as any,
      mappedAt: '2026-12-03T00:00:00.000Z',
      model: MODEL,
      provider: 'cloudflare-workers-ai',
      transport
    }).then(result => ({ result, requestCount: () => requestCount }));
  }

  it('names a cut stream as what it is, not as an HTTP 200', async () => {
    const { result, requestCount } = await mapWith(() => new Response(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '{"entries":[' }, finish_reason: null }] })}\n\n`,
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    ));
    expect(result.status).toBe('failed');
    expect(result.failureCategory).toBe('STREAM_INTERRUPTED');
    // Mapping is best-effort: one attempt, then the article publishes without a map.
    expect(requestCount()).toBe(1);
  });

  it('does not read a provider message as an editorial verdict', async () => {
    const { result } = await mapWith(() => new Response(
      JSON.stringify({ success: false, errors: [{ code: 8000, message: 'max_completion_tokens is too high for this model' }] }),
      { status: 400, headers: { 'content-type': 'application/json' } }
    ));
    expect(result.failureCategory).toBe('INVALID_REQUEST');
  });

  it('reports an unreadable setting as a configuration failure', async () => {
    process.env.JURYPRESS_WORKERS_AI_MAX_OUTPUT_TOKENS = '32k';
    try {
      const transport = new WorkersAiTransport({
        fetchImpl: async () => { throw new Error('must not be reached'); }
      });
      const result = await mapEvidence({
        content: fixture.generatedOutput,
        articleHash: 'a'.repeat(64),
        evidences: fixture.context.evidences as any,
        mappedAt: '2026-12-03T00:00:00.000Z',
        model: MODEL,
        provider: 'cloudflare-workers-ai',
        transport
      });
      expect(result.status).toBe('failed');
      expect(result.failureCategory).toBe('INVALID_CONFIGURATION');
    } finally {
      delete process.env.JURYPRESS_WORKERS_AI_MAX_OUTPUT_TOKENS;
    }
  });
});

describe('the record guard looks for a secret in the form a transport sends it', () => {
  it('finds a credential whose stored value carries a trailing newline', () => {
    // A secret pasted with a newline is sent trimmed. Searching for it untrimmed would look
    // for the newline too, and miss the value sitting in a record.
    const env = { CLOUDFLARE_WORKERS_AI_API_TOKEN: `${API_TOKEN}\n` };
    expect(() => assertNoSecrets(JSON.stringify({ leaked: API_TOKEN }), env)).toThrow(/CLOUDFLARE_WORKERS_AI_API_TOKEN/);
    expect(() => assertNoSecrets(JSON.stringify({ fine: 'nothing here' }), env)).not.toThrow();
  });
});
