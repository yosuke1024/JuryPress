import { describe, it, expect } from 'vitest';
import {
  DEFAULT_LLM_PROVIDER,
  GEMINI_DEFAULT_MODEL,
  LLM_PROVIDERS,
  LlmProviderConfigurationError,
  assertProviderCredentials,
  authenticationModeFor,
  isLlmProvider,
  resolveGenerationModel,
  resolveMappingModel,
  resolveProvider,
  strictParse
} from '../../src/lib/evaluation/llm-transport';
import { createTransport } from '../../src/lib/evaluation/transport-factory';

/**
 * Provider selection is the one decision that must never guess.
 *
 * Every case here is about the same property: the run either uses the provider the operator
 * chose, with that provider's credentials, or it stops. There is no path where a typo, a missing
 * secret, or a failure on one provider quietly routes the run to the other — that would put two
 * providers' output under one run key and make the whole comparison meaningless.
 */
describe('provider resolution is fail-closed', () => {
  it('defaults to Gemini when nothing is configured', () => {
    expect(resolveProvider({})).toBe('gemini');
    expect(DEFAULT_LLM_PROVIDER).toBe('gemini');
  });

  it('treats an empty or whitespace value as unset rather than as an error', () => {
    // A workflow that passes `${{ vars.X }}` for an unset variable sends an empty string.
    expect(resolveProvider({ JURYPRESS_LLM_PROVIDER: '' })).toBe('gemini');
    expect(resolveProvider({ JURYPRESS_LLM_PROVIDER: '   ' })).toBe('gemini');
  });

  it('resolves each supported provider', () => {
    expect(resolveProvider({ JURYPRESS_LLM_PROVIDER: 'gemini' })).toBe('gemini');
    expect(resolveProvider({ JURYPRESS_LLM_PROVIDER: 'anthropic-claude-code' }))
      .toBe('anthropic-claude-code');
    expect(resolveProvider({ JURYPRESS_LLM_PROVIDER: 'cloudflare-workers-ai' }))
      .toBe('cloudflare-workers-ai');
  });

  it('refuses an unknown provider instead of falling back to the default', () => {
    // The failure mode this prevents: a typo in a repository variable silently publishing a
    // month of articles from a provider nobody selected.
    expect(() => resolveProvider({ JURYPRESS_LLM_PROVIDER: 'claude' }))
      .toThrow(LlmProviderConfigurationError);
    expect(() => resolveProvider({ JURYPRESS_LLM_PROVIDER: 'anthropic' }))
      .toThrow(/Unknown LLM provider/);
    expect(() => resolveProvider({ JURYPRESS_LLM_PROVIDER: 'openai' }))
      .toThrow(/Unknown LLM provider/);
    // Near-misses of a real provider name are typos too, not selections.
    expect(() => resolveProvider({ JURYPRESS_LLM_PROVIDER: 'workers-ai' }))
      .toThrow(/Unknown LLM provider/);
    expect(() => resolveProvider({ JURYPRESS_LLM_PROVIDER: 'cloudflare' }))
      .toThrow(/Unknown LLM provider/);
  });

  it('exposes exactly the providers that have a transport', () => {
    expect([...LLM_PROVIDERS]).toEqual(['gemini', 'anthropic-claude-code', 'cloudflare-workers-ai']);
    for (const provider of LLM_PROVIDERS) {
      expect(createTransport(provider).provider).toBe(provider);
    }
    expect(isLlmProvider('gemini')).toBe(true);
    expect(isLlmProvider('gpt')).toBe(false);
  });
});

describe('credential preflight requires only the selected provider', () => {
  it('accepts a Gemini run with no Claude secret present', () => {
    expect(() => assertProviderCredentials('gemini', { GEMINI_API_KEY: 'k' })).not.toThrow();
  });

  it('accepts a Claude run with no Gemini secret present', () => {
    expect(() => assertProviderCredentials('anthropic-claude-code', {
      CLAUDE_CODE_OAUTH_TOKEN: 't'
    })).not.toThrow();
  });

  it('accepts a Workers AI run with neither a Gemini nor a Claude secret present', () => {
    expect(() => assertProviderCredentials('cloudflare-workers-ai', {
      CLOUDFLARE_WORKERS_AI_API_TOKEN: 't',
      CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef'
    })).not.toThrow();
  });

  it('requires both halves of the Workers AI credential', () => {
    expect(() => assertProviderCredentials('cloudflare-workers-ai', {}))
      .toThrow(/CLOUDFLARE_WORKERS_AI_API_TOKEN/);
    expect(() => assertProviderCredentials('cloudflare-workers-ai', {
      CLOUDFLARE_WORKERS_AI_API_TOKEN: 't'
    })).toThrow(/CLOUDFLARE_ACCOUNT_ID/);
    expect(() => assertProviderCredentials('cloudflare-workers-ai', {
      CLOUDFLARE_WORKERS_AI_API_TOKEN: '',
      CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef'
    })).toThrow(/CLOUDFLARE_WORKERS_AI_API_TOKEN/);
  });

  it('never accepts the deploy token in place of the Workers AI token', () => {
    // CLOUDFLARE_API_TOKEN can rewrite the Worker and its routes. The generation step reads
    // untrusted evidence and must not be handed it just because it happens to be a Cloudflare
    // token.
    expect(() => assertProviderCredentials('cloudflare-workers-ai', {
      CLOUDFLARE_API_TOKEN: 'deploy-token',
      CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef'
    })).toThrow(/CLOUDFLARE_WORKERS_AI_API_TOKEN/);
  });

  it('refuses an account identifier that is not one, without echoing it', () => {
    // The identifier becomes a URL path segment, so its shape is checked before it is used.
    const hostile = '../../zones/purge?x=secret-looking-value';
    try {
      assertProviderCredentials('cloudflare-workers-ai', {
        CLOUDFLARE_WORKERS_AI_API_TOKEN: 't',
        CLOUDFLARE_ACCOUNT_ID: hostile
      });
      throw new Error('expected a configuration error');
    } catch (e: any) {
      expect(e).toBeInstanceOf(LlmProviderConfigurationError);
      expect(e.message).toMatch(/CLOUDFLARE_ACCOUNT_ID/);
      expect(e.message).not.toContain(hostile);
    }
  });

  it('fails closed when the selected provider has no credential', () => {
    expect(() => assertProviderCredentials('gemini', {})).toThrow(/GEMINI_API_KEY/);
    expect(() => assertProviderCredentials('anthropic-claude-code', {}))
      .toThrow(/CLAUDE_CODE_OAUTH_TOKEN/);
    // A secret wired from an unset GitHub secret arrives as an empty string, not as absent.
    expect(() => assertProviderCredentials('anthropic-claude-code', {
      CLAUDE_CODE_OAUTH_TOKEN: ''
    })).toThrow(/CLAUDE_CODE_OAUTH_TOKEN/);
  });

  it('refuses to run Claude when an API key would silently override the subscription', () => {
    // ANTHROPIC_API_KEY wins over subscription auth inside the CLI, so a run would move onto
    // metered billing with nothing in the record to show it. Refuse rather than bill by accident.
    expect(() => assertProviderCredentials('anthropic-claude-code', {
      CLAUDE_CODE_OAUTH_TOKEN: 't',
      ANTHROPIC_API_KEY: 'sk-ant-xxx'
    })).toThrow(/would override subscription/);
  });

  it('never puts a credential value in the error message', () => {
    const secret = 'sk-ant-super-secret-value';
    try {
      assertProviderCredentials('anthropic-claude-code', {
        CLAUDE_CODE_OAUTH_TOKEN: 't',
        ANTHROPIC_API_KEY: secret
      });
      throw new Error('expected a configuration error');
    } catch (e: any) {
      expect(e.message).not.toContain(secret);
    }
  });
});

describe('model resolution', () => {
  it('preserves Gemini resolution exactly, including the historical default', () => {
    // Regression guard: no workflow sets GEMINI_MODEL, so production has always run on this
    // default. Provider abstraction must not have moved it.
    expect(resolveGenerationModel('gemini', {})).toBe(GEMINI_DEFAULT_MODEL);
    expect(resolveGenerationModel('gemini', { GEMINI_MODEL: 'gemini-x' })).toBe('gemini-x');
    expect(resolveMappingModel('gemini', {})).toBe(GEMINI_DEFAULT_MODEL);
    expect(resolveMappingModel('gemini', { GEMINI_MODEL: 'gemini-x' })).toBe('gemini-x');
    expect(resolveMappingModel('gemini', {
      GEMINI_MODEL: 'gemini-x',
      GEMINI_MAPPING_MODEL: 'gemini-map'
    })).toBe('gemini-map');
  });

  it('gives Claude no default model at all', () => {
    // A pinned identifier is the point of the comparison. Substituting one silently would make
    // two runs incomparable without anything in the record saying so.
    expect(() => resolveGenerationModel('anthropic-claude-code', {}))
      .toThrow(/JURYPRESS_GENERATION_MODEL/);
    expect(() => resolveGenerationModel('anthropic-claude-code', {
      JURYPRESS_GENERATION_MODEL: '  '
    })).toThrow(/JURYPRESS_GENERATION_MODEL/);
    expect(resolveGenerationModel('anthropic-claude-code', {
      JURYPRESS_GENERATION_MODEL: 'claude-opus-5'
    })).toBe('claude-opus-5');
  });

  it('runs Claude mapping on the generation model until it is split deliberately', () => {
    // The initial migration adds ONE variable — the provider. A second model difference would
    // make an unexplained mapping result impossible to attribute.
    expect(resolveMappingModel('anthropic-claude-code', {
      JURYPRESS_GENERATION_MODEL: 'claude-opus-5'
    })).toBe('claude-opus-5');
    expect(resolveMappingModel('anthropic-claude-code', {
      JURYPRESS_GENERATION_MODEL: 'claude-opus-5',
      JURYPRESS_MAPPING_MODEL: 'claude-sonnet-5'
    })).toBe('claude-sonnet-5');
  });

  it('gives Workers AI no default model either', () => {
    // Its catalogue retires models in batches; a default written into the code would be a
    // failure scheduled for a date nobody chose.
    expect(() => resolveGenerationModel('cloudflare-workers-ai', {}))
      .toThrow(/"cloudflare-workers-ai" requires JURYPRESS_GENERATION_MODEL/);
    expect(resolveGenerationModel('cloudflare-workers-ai', {
      JURYPRESS_GENERATION_MODEL: '@cf/zai-org/glm-5.3'
    })).toBe('@cf/zai-org/glm-5.3');
    expect(resolveMappingModel('cloudflare-workers-ai', {
      JURYPRESS_GENERATION_MODEL: '@cf/zai-org/glm-5.3'
    })).toBe('@cf/zai-org/glm-5.3');
    expect(resolveMappingModel('cloudflare-workers-ai', {
      JURYPRESS_GENERATION_MODEL: '@cf/zai-org/glm-5.3',
      JURYPRESS_MAPPING_MODEL: '@cf/qwen/qwen3.8-27b'
    })).toBe('@cf/qwen/qwen3.8-27b');
  });

  it('refuses a model identifier left over from the other provider', () => {
    // Claude and Workers AI share the two model variables. Switching the provider and
    // forgetting the model must stop on the preflight, not after a candidate is reserved.
    expect(() => resolveGenerationModel('cloudflare-workers-ai', {
      JURYPRESS_GENERATION_MODEL: 'claude-opus-5'
    })).toThrow(/not a Workers AI model identifier/);
    expect(() => resolveMappingModel('cloudflare-workers-ai', {
      JURYPRESS_GENERATION_MODEL: '@cf/zai-org/glm-5.3',
      JURYPRESS_MAPPING_MODEL: 'claude-sonnet-5'
    })).toThrow(/JURYPRESS_MAPPING_MODEL/);
    expect(() => resolveGenerationModel('anthropic-claude-code', {
      JURYPRESS_GENERATION_MODEL: '@cf/zai-org/glm-5.3'
    })).toThrow(/requires a Claude model identifier/);
    expect(() => resolveMappingModel('anthropic-claude-code', {
      JURYPRESS_GENERATION_MODEL: 'claude-opus-5',
      JURYPRESS_MAPPING_MODEL: '@cf/qwen/qwen3.8-27b'
    })).toThrow(/JURYPRESS_MAPPING_MODEL/);
  });

  it('keeps a Workers AI run on models Workers AI hosts', () => {
    // The same endpoint can route to third-party providers. Reaching one through a provider
    // named cloudflare-workers-ai would be a change of provider nothing recorded.
    for (const model of ['openai/gpt-5', 'gpt-oss-120b', '@cf/', '@cf/openai', '@xx/a/b',
      '@cf/a/b c', '@cf/a/b/c', '@cf/a/b\n@cf/c/d', '@cf/a/b;rm']) {
      expect(() => resolveGenerationModel('cloudflare-workers-ai', {
        JURYPRESS_GENERATION_MODEL: model
      })).toThrow(/not a Workers AI model identifier/);
    }
    for (const model of ['@cf/openai/gpt-oss-120b', '@hf/nousresearch/hermes-2-pro-mistral-7b',
      '@cf/deepseek-ai/deepseek-v4.1-flash-1017', '@cf/moondream/moondream3.1-9B-A2B']) {
      expect(resolveGenerationModel('cloudflare-workers-ai', {
        JURYPRESS_GENERATION_MODEL: model
      })).toBe(model);
    }
  });

  it('never lets Gemini variables reach Claude model resolution, or the reverse', () => {
    expect(() => resolveGenerationModel('anthropic-claude-code', { GEMINI_MODEL: 'gemini-x' }))
      .toThrow(/JURYPRESS_GENERATION_MODEL/);
    expect(resolveGenerationModel('gemini', { JURYPRESS_GENERATION_MODEL: 'claude-opus-5' }))
      .toBe(GEMINI_DEFAULT_MODEL);
  });
});

describe('provenance helpers', () => {
  it('reports the authentication mode without touching the credential', () => {
    expect(authenticationModeFor('gemini')).toBe('api_key');
    expect(authenticationModeFor('anthropic-claude-code')).toBe('subscription_oauth');
    expect(authenticationModeFor('cloudflare-workers-ai')).toBe('api_token');
  });

  it('parses strictly and identically for every provider', () => {
    // strictParse itself forgives nothing. The fence unwrap and the bracket recovery live one
    // level up, in parseWithStructuralRecovery, where every use is recorded on the record.
    expect(strictParse('{"a":1}')).toEqual({ a: 1 });
    expect(strictParse('```json\n{"a":1}\n```')).toBeNull();
    expect(strictParse('Here is the JSON: {"a":1}')).toBeNull();
    expect(strictParse('')).toBeNull();
  });
});
