import { rmSync } from 'node:fs';
import { Agent } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/request-context';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Point app data at a temp dir before any module builds the global auth storage,
// so these tests never read or write a real auth.json.
const appDataDir = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/mastracode-prompt-cache-routes-${process.pid}-${Date.now()}`;
  process.env.MASTRA_APP_DATA_DIR = dir;
  return dir;
});

import { createAnthropicCacheProcessor } from '../../providers/anthropic-prompt-cache.js';
import { reloadAuthStorage } from '../mastracode-gateway.js';
import { resolveModel } from '../model.js';

/**
 * The cache marks on the first request one agent turn sends. The model is resolved the way subagents, the goal judge
 * and the observer resolve theirs: without the `{ id, model }` label the main agent's model carries.
 */
async function sentCacheControls(modelId: string, scope?: 'conversation' | 'system' | 'none') {
  const bodies: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof init?.body === 'string') bodies.push(JSON.parse(init.body));
      // Only the request matters; a client error ends the turn without retries.
      return new Response(JSON.stringify({ error: { message: 'stubbed' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  const requestContext = new RequestContext();
  const processor = scope === 'none' ? undefined : createAnthropicCacheProcessor({ scope });
  const agent = new Agent({
    id: 'cache-wire',
    name: 'cache-wire',
    instructions: 'Instructions',
    model: resolveModel(modelId, { requestContext }),
    inputProcessors: processor ? [processor] : [],
  });
  await agent.generate('hi', { requestContext, maxRetries: 0 }).catch(() => {});
  expect(bodies.length).toBeGreaterThan(0);
  return JSON.stringify(bodies[0]).match(/"cache_control":\{[^}]*\}/g) ?? [];
}

const oneHour = '"cache_control":{"type":"ephemeral","ttl":"1h"}';
const fiveMinutes = '"cache_control":{"type":"ephemeral","ttl":"5m"}';

describe('Anthropic prompt caching comes from the cache processor on every route', () => {
  beforeEach(() => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test');
    vi.stubEnv('MASTRA_GATEWAY_API_KEY', '');
    reloadAuthStorage();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    rmSync(appDataDir, { recursive: true, force: true });
  });

  it('marks a direct Anthropic call, and the model alone marks nothing', async () => {
    expect(await sentCacheControls('anthropic/claude-opus-4-6', 'none')).toEqual([]);
    expect(await sentCacheControls('anthropic/claude-opus-4-6')).toEqual([oneHour, oneHour]);
  });

  it('caches only the instructions of a background call', async () => {
    expect(await sentCacheControls('anthropic/claude-opus-4-6', 'system')).toEqual([fiveMinutes]);
  });

  it.each(['msk-gateway-test', 'mskv2_test'])(
    'marks a gateway call with the organization key %s, and the model alone marks nothing',
    async key => {
      vi.stubEnv('MASTRA_GATEWAY_API_KEY', key);
      expect(await sentCacheControls('mastra/anthropic/claude-opus-4-6', 'none')).toEqual([]);
      expect(await sentCacheControls('mastra/anthropic/claude-opus-4-6')).toEqual([oneHour, oneHour]);
    },
  );

  it('sends no marks on a gateway call with a project key, where the gateway owns the cache', async () => {
    vi.stubEnv('MASTRA_GATEWAY_API_KEY', 'msk_project_test');
    expect(await sentCacheControls('mastra/anthropic/claude-opus-4-6')).toEqual([]);
    expect(await sentCacheControls('mastra/anthropic/claude-opus-4-6', 'system')).toEqual([]);
  });
});
