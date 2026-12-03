/**
 * A Factory session runs a model pack through the Mastra Gateway: Gemini 4 Neon first,
 * Claude Opus 5.5 second. The Gateway answers Gemini with HTTP 200, streams part of the
 * reply, then reports a failure inside the stream:
 *
 *   data: {"error":{"type":"gateway_error","code":"thinking_origin_unavailable","message":"thinking_origin_unavailable"}}
 *
 * That frame is what `services/gateway` (platform) sends when it cannot record where a
 * Gemini thought signature came from after the stream has started (chat transport,
 * `failureReason = 'thinking_origin_unavailable'`). Seen in Factory as:
 *
 *   "Gemini 4 Neon failed, switched to Claude Opus 5.5"
 *   "Run stopped: thinking_origin_unavailable"
 *
 * The notice says the run switched, but Claude never received a request. What the
 * person should get instead: the error, then the switch, then Claude's answer, all saved.
 *
 * Technical: the OpenRouter client turns an in-band error frame into an `error` stream
 * part; it does not throw. Core's `executeStreamWithFallbackModels` only moves to the
 * next model when the attempt throws, so the attempt "succeeds" with an error chunk.
 * `processAPIError` then runs `AccountRotationProcessor`, which announces the hop and
 * returns `retry: false`, expecting core to advance. Nothing advances. (#21280)
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LLMock } from '@copilotkit/aimock';
import { EventEmitterPubSub } from '@mastra/core/events';
import { RequestContext } from '@mastra/core/request-context';
import { LibSQLStore } from '@mastra/libsql';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveAuthenticatedCredentialTenant, setCredentialStoreProvider } from '../agents/credential-resolver.js';
import type { CredentialStore } from '../auth/types.js';
import { createMastraCode } from '../index.js';
import { MODEL_FALLBACK_PART_TYPE, parseModelFallbackPart } from '../model-fallback.js';
import { MASTRA_GATEWAY_PROVIDER } from '../onboarding/settings.js';

vi.setConfig({ testTimeout: 60_000 });

const OWNER = { workosId: 'user-a', organizationId: 'org-1' };
const GEMINI = 'mastra/google/gemini-4-neon';
const CLAUDE = 'mastra/anthropic/claude-opus-5-5';
/** The model ids the Gateway receives: the `mastra/` prefix only picks the Gateway route. */
const GEMINI_WIRE = 'google/gemini-4-neon';
const CLAUDE_WIRE = 'anthropic/claude-opus-5-5';

const chunk = (delta: Record<string, unknown>) => ({
  id: 'gen-gemini-1',
  object: 'chat.completion.chunk',
  created: 1_764_000_000,
  model: GEMINI_WIRE,
  choices: [{ index: 0, delta, finish_reason: null }],
});

/** Gemini starts answering, then the Gateway fails the stream after it has started. */
const GEMINI_FAILS_IN_BAND = {
  raw: {
    wire: 'openai-chat' as const,
    // The Gateway ends the response after the error frame, without `[DONE]`.
    done: false,
    events: [
      chunk({ role: 'assistant', content: '' }),
      chunk({ content: 'Let me look at the transport first. ' }),
      {
        error: {
          type: 'gateway_error',
          code: 'thinking_origin_unavailable',
          message: 'thinking_origin_unavailable',
        },
      },
    ],
  },
};

const tenantStore = (keys: Record<string, string>): CredentialStore => ({
  allowEnvironmentFallback: false,
  reload: () => {},
  get: provider => (keys[provider] ? { type: 'api_key', key: keys[provider] } : undefined),
  getStoredApiKey: provider => keys[provider],
  getApiKey: async provider => keys[provider],
});

let directory: string;
let gateway: LLMock;
let stops: Array<() => Promise<void> | void>;

beforeEach(async () => {
  directory = mkdtempSync(path.join(tmpdir(), 'mastracode-in-band-fallback-'));
  gateway = new LLMock({ port: 0 });
  await gateway.start();
  vi.stubEnv('MASTRA_GATEWAY_URL', gateway.url.replace(/\/+$/, ''));
  vi.stubEnv('MASTRA_GATEWAY_API_KEY', '');
  vi.stubEnv('ANTHROPIC_API_KEY', 'process-env-key-must-not-be-used');
  vi.stubEnv('OPENAI_API_KEY', 'process-env-key-must-not-be-used');
  vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', 'process-env-key-must-not-be-used');
  vi.stubEnv('MASTRA_APP_DATA_DIR', path.join(directory, 'app-data'));
  vi.stubEnv('MASTRACODE_DISABLE_UNIX_SOCKET_PUBSUB', '1');
  vi.stubEnv('MASTRACODE_DISABLE_OBSERVATIONAL_MEMORY', '1');
  stops = [];
  // "Your Mastra Gateway API key": the Factory's own Gateway key, no provider keys.
  setCredentialStoreProvider(
    () => tenantStore({ [MASTRA_GATEWAY_PROVIDER]: 'msk_tenant-gateway-key' }),
    async requestContext => resolveAuthenticatedCredentialTenant(requestContext),
  );
});

afterEach(async () => {
  setCredentialStoreProvider(undefined);
  for (const stop of stops.splice(0).reverse()) await stop();
  await gateway.stop();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

/** The models each turn request went to, in order; side calls (thread titles) are left out. */
const turnModels = () =>
  gateway
    .getRequests()
    .map(request => String((request.body as { model?: unknown } | null)?.model))
    .filter(model => model === GEMINI_WIRE || model === CLAUDE_WIRE);

async function startFactorySession() {
  const settingsPath = path.join(directory, 'settings.json');
  writeFileSync(
    settingsPath,
    JSON.stringify({
      onboarding: { skippedAt: '2026-01-01T00:00:00.000Z', version: 1 },
      models: { activeModelPackId: null, modeDefaults: { build: GEMINI, plan: GEMINI } },
    }),
  );
  const storage = new LibSQLStore({ id: 'in-band-fallback', url: `file:${path.join(directory, 'mastra.db')}` });
  const code = await createMastraCode({
    cwd: directory,
    homeDir: directory,
    configDir: '.mastracode-test',
    settingsPath,
    storage,
    storageBackend: 'libsql',
    pubsub: new EventEmitterPubSub(),
    disableMcp: true,
    disableHooks: true,
    disableEnvFile: true,
    disablePlugins: true,
    disableGithubSignals: true,
    createInitialThread: false,
    // The session's model pack, as Factory passes it.
    resolveModelRoute: () => [{ modelId: GEMINI }, { modelId: CLAUDE }],
  });
  stops.push(() => code.controller.shutdown?.());
  const session = await code.controller.createSession({
    id: 'session-a',
    resourceId: 'session-a',
    ownerId: OWNER.workosId,
    requestContext: new RequestContext([['user', { ...OWNER }]]),
  });
  const threadId = session.thread.getId()!;

  const send = async (content: string) => {
    await session.sendMessage({ content, requestContext: new RequestContext([['user', { ...OWNER }]]) });
    await vi.waitFor(() => expect(session.run.isRunning()).toBe(false), { timeout: 30_000 });
  };
  /**
   * The saved transcript of the replies, as a person reads it in Factory: text, the
   * error card, and the "switched to" row, in order.
   */
  const savedTranscript = async () =>
    (await session.thread.listMessages({ threadId }))
      .filter(message => message.role === 'assistant')
      .flatMap(message => message.content.parts)
      .flatMap(part => {
        if (part.type === 'text') return [`text: ${part.text}`];
        if (part.type === 'error') return [`error: ${part.error.message}`];
        if (part.type === MODEL_FALLBACK_PART_TYPE) {
          const fallback = parseModelFallbackPart((part as { data?: unknown }).data);
          return [`switched: ${fallback?.from.entryId} -> ${fallback?.to.entryId}`];
        }
        return [];
      });
  return { send, savedTranscript };
}

describe('a Factory session on the Mastra Gateway whose first model fails inside the stream', () => {
  // Known bug, deterministic: today the Gateway only ever sees the Gemini request, the
  // run stops with `thinking_origin_unavailable`, and the switch row is saved before
  // the error. The person has to send again; the next message starts on Claude only
  // because the hop was recorded on the thread. Flip to `it` with the fix for #21280.
  it.fails('shows the error, then the switch, then the fallback model answers', async () => {
    gateway.on({ model: GEMINI_WIRE }, GEMINI_FAILS_IN_BAND);
    gateway.on({ model: CLAUDE_WIRE }, { content: 'Finished on Claude' });
    const { send, savedTranscript } = await startFactorySession();

    await send('Fix the gateway transport.');

    // The switch the notice announces actually happens: Claude gets the turn.
    expect(turnModels()).toEqual([GEMINI_WIRE, CLAUDE_WIRE]);
    // The person sees what happened, in the order it happened, and it is all saved.
    await vi.waitFor(
      async () =>
        expect(await savedTranscript()).toEqual([
          'text: Let me look at the transport first. ',
          'error: thinking_origin_unavailable',
          `switched: ${GEMINI} -> ${CLAUDE}`,
          'text: Finished on Claude',
        ]),
      { timeout: 10_000 },
    );
  });
});
