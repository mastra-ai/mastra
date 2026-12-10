import { getThreadOMMetadata } from '@mastra/core/memory';
import type { Plugin } from '@opencode/plugin';
import type { RpcHandlers } from '@opencode/plugin/promise/rpc';
import { optionThresholds, optionsSchema } from '../config.js';
import { forwardStatus } from '../host/rpc.js';
import { MastraOm } from '../rpc.js';
import type { Observations, RpcStatus } from '../rpc.js';
import type { Register, RegisterInert, Runtime } from './contracts.js';
import { warn } from './log.js';
import { settingsOf } from './settings.js';

/**
 * Registers the handlers of the `mastra-om` contract for this location and forwards the status
 * store's changes as its `status.changed` and `activity` events. The cleanup stops the
 * forwarding and removes the registration.
 */
export const register: Register = async (ctx, runtime) => {
  const registration = await ctx.rpc.register(MastraOm, handlers(ctx, runtime));
  const unsubscribe = forwardStatus(runtime.status, registration);
  return async () => {
    unsubscribe();
    await registration.dispose();
  };
};

/**
 * The live handlers. Input shapes are guaranteed by the contract's schemas, which the host checks
 * before a handler runs.
 */
export function handlers(ctx: Pick<Plugin.Context, 'storage'>, runtime: Runtime): RpcHandlers<typeof MastraOm> {
  const settings = settingsOf(runtime);
  return {
    'status.get': logged('status.get', async ({ sessionID }) => {
      const status = runtime.status.get(sessionID);
      // Before the engine first reports on a session, the footer still needs the thresholds the
      // session would run with, or it has nothing to divide by.
      const values = await settings.load(ctx.storage);
      return {
        status: {
          ...status,
          messageThreshold: status.messageThreshold || values.messageTokens,
          observationThreshold: status.observationThreshold || values.observationTokens,
        },
        activity: runtime.status.recent(sessionID),
      };
    }),

    'observations.get': logged('observations.get', ({ sessionID }) => readObservations(runtime, sessionID)),

    'settings.get': logged('settings.get', async () => {
      await settings.load(ctx.storage);
      return settings.view();
    }),

    'settings.set': logged('settings.set', patch => settings.set(ctx.storage, patch)),

    attach: logged('attach', async ({ sessionID }, call) => {
      try {
        await runtime.attach(sessionID, (done, total) => runtime.status.set(sessionID, { attach: { done, total } }));
        return {};
      } catch (error) {
        const reason = unavailableReason(error);
        if (reason === undefined) throw error;
        return call.error('unavailable', `Memory cannot attach to this session: ${reason}`, { reason });
      } finally {
        runtime.status.set(sessionID, { attach: undefined });
      }
    }),

    clear: logged('clear', async ({ sessionID }) => {
      await runtime.clearSession(sessionID);
      // The store keeps the counters of the removed record until the engine reports again.
      runtime.status.set(sessionID, {
        phase: 'idle',
        pendingTokens: 0,
        observationTokens: 0,
        bufferedChunks: 0,
        lastError: undefined,
      });
      return {};
    }),
  };
}

/**
 * Reads the session's record and the Observer's thread metadata. The engine's storage is shared
 * by every engine, so the session's own engine reads it whatever thresholds it runs with.
 */
async function readObservations(runtime: Runtime, sessionID: string): Promise<Observations> {
  const om = runtime.engine(sessionID);
  const [record, thread] = await Promise.all([
    om.getRecord(sessionID),
    om.getStorage().getThreadById({ threadId: sessionID }),
  ]);
  const metadata = getThreadOMMetadata(thread?.metadata);
  return {
    sessionID,
    ...(record?.activeObservations ? { observations: record.activeObservations } : {}),
    ...(metadata?.currentTask ? { currentTask: metadata.currentTask } : {}),
    ...(metadata?.suggestedResponse ? { suggestedResponse: metadata.suggestedResponse } : {}),
    observationTokens: record?.observationTokenCount ?? 0,
    generation: record?.generationCount ?? 0,
    ...(record?.updatedAt ? { updatedAt: new Date(record.updatedAt).getTime() } : {}),
  };
}

/**
 * The reason of an attach rejection that means "not possible for this session", or undefined for
 * any other failure. Attach rejects with an `Error` whose message is `unavailable`, optionally
 * followed by `: <reason>`.
 */
function unavailableReason(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const match = /^unavailable(?::\s*(.+))?$/s.exec(error.message);
  if (match === null) return undefined;
  return match[1] ?? 'backlog attach is not available in this version';
}

/**
 * Logs a handler failure before the host turns it into `rpc.internal`, which carries no message
 * (see src/host/rpc.ts), so the cause is still in the server log.
 */
function logged<Args extends unknown[], Result>(
  name: string,
  handler: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result> {
  return async (...args) => {
    try {
      return await handler(...args);
    } catch (error) {
      warn(`The ${name} memory request failed`, error);
      throw error;
    }
  };
}

/**
 * Registers handlers that answer without a runtime, so the TUI degrades without errors and can
 * say why memory is off. The inert `status.get` answers with `managed: false`, `reason:
 * 'invalid-options'` and the human-readable `reason` in `lastError.message`, which is where the TUI
 * reads it. The inert `attach` answers with the typed `unavailable` error; `settings.set` and
 * `clear` reject, since nothing they change would apply.
 */
export const registerInert: RegisterInert = async (ctx, reason) => {
  const registration = await ctx.rpc.register(MastraOm, inertHandlers(reason));
  return () => registration.dispose();
};

/** The inert handlers for {@link registerInert}, separate so tests can call them directly. */
export function inertHandlers(reason: string): RpcHandlers<typeof MastraOm> {
  // The preset's thresholds, since the options that would override them did not parse.
  const defaults = optionThresholds(optionsSchema.parse(undefined));
  const at = Date.now();
  const status = (sessionID: string): RpcStatus => ({
    sessionID,
    managed: false,
    reason: 'invalid-options',
    phase: 'idle',
    pendingTokens: 0,
    messageThreshold: defaults.messageTokens,
    observationTokens: 0,
    observationThreshold: defaults.observationTokens,
    bufferedChunks: 0,
    models: { observer: '', reflector: '' },
    lastError: { message: reason, at },
  });
  const off = () => Promise.reject(new Error(`Memory is off: ${reason}`));
  return {
    'status.get': async ({ sessionID }) => ({ status: status(sessionID), activity: [] }),
    'observations.get': async ({ sessionID }) => ({ sessionID, observationTokens: 0, generation: 0 }),
    'settings.get': async () => ({ values: defaults, defaults }),
    'settings.set': off,
    attach: async (_input, call) => call.error('unavailable', `Memory is off: ${reason}`, { reason }),
    clear: off,
  };
}
