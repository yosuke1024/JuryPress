import { describe, expect, it } from 'vitest';
import { experimental_readRawConfig, unstable_readConfig } from 'wrangler';

/**
 * The Wrangler configs, read by Wrangler itself rather than by a parser of our own.
 *
 * Every publishing workflow ends in a plain `wrangler deploy` against wrangler.jsonc, so what
 * that file declares decides what a deploy asks Cloudflare to do. Two properties of it are
 * load-bearing and invisible in a diff that "only tidies the config", which is why they are
 * pinned here — against the same reader the deploy uses, so a comment, a trailing comma or an
 * environment block cannot make this test and the deploy disagree about what the file says.
 */
function rawConfig(file: string): Record<string, any> {
  return experimental_readRawConfig({ config: file }).rawConfig as Record<string, any>;
}

/** The route list `wrangler deploy` would send, resolved the way the command resolves it. */
function routesADeployWouldSend(file: string): unknown[] {
  const config = unstable_readConfig({ config: file }) as { routes?: unknown[]; route?: unknown };
  return config.routes ?? (config.route ? [config.route] : []);
}

describe('production Wrangler config', () => {
  it('declares no routes, so a deploy never calls the routes API', () => {
    // From 2026-09-19 that call was refused for the deploy token with a 403 Wrangler does not
    // recover from. The upload had already succeeded, but the command exited 1: every publish
    // and diary run went red at its last step, and the state sync that follows a deploy never
    // ran — from then until this was noticed in December. The routes live in the Cloudflare
    // dashboard and do not change from one deploy to the next.
    expect(routesADeployWouldSend('wrangler.jsonc')).toEqual([]);

    const raw = rawConfig('wrangler.jsonc');
    expect(raw).not.toHaveProperty('routes');
    expect(raw).not.toHaveProperty('route');
    // An environment block could reintroduce them just as well.
    for (const [name, env] of Object.entries((raw.env ?? {}) as Record<string, object>)) {
      expect(env, `env.${name}`).not.toHaveProperty('routes');
      expect(env, `env.${name}`).not.toHaveProperty('route');
    }
  });

  it('deploys to the Worker the dashboard routes are attached to', () => {
    // With routes managed outside this file, the name is the only link between a deploy and
    // the public site. A renamed Worker deploys successfully to somewhere nothing routes to.
    expect(rawConfig('wrangler.jsonc').name).toBe('jurypress');
  });

  it('still serves the built site as static assets', () => {
    expect(rawConfig('wrangler.jsonc').assets).toMatchObject({ directory: './deploy' });
  });
});

describe('preview Wrangler config', () => {
  it('can never deploy over production or onto its routes', () => {
    expect(rawConfig('wrangler.preview.jsonc').name).not.toBe('jurypress');
    expect(routesADeployWouldSend('wrangler.preview.jsonc')).toEqual([]);
  });
});
