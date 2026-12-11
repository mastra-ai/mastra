import { getThreadOMMetadata } from '@mastra/core/memory';
import type { Plugin } from '@opencode/plugin';
import type { RpcHandlers } from '@opencode/plugin/promise/rpc';
import { optionThresholds, optionsSchema } from '../config.js';
import { forwardStatus } from '../host/rpc.js';
import { MastraOm } from '../rpc.js';
import type { Observations, RpcStatus } from '../rpc.js';
import type { InertReason, Register, RegisterInert, Runtime } from './contracts.js';
import { warn } from './log.js';
import { settingsOf } from './settings.js';
import { errorLine, hasRequested, initialStatus } from './status.js';

/** The parts of the runtime the handlers use. */
export type HandlerRuntime = Pick<Runtime, 'options' | 'shared' | 'status' | 'engine' | 'attach' | 'clearSession'>;

/**
 * Registers the handlers of the `mastra-om` contract for this location and forwards the status
 * store's changes as its `status.changed` and `activity` events. The cleanup stops the
 * forwarding and removes the registration.
 */
export const register: Register = (ctx, runtime) => registerHandlers(ctx, runtime);

/** {@link register} over the narrower context and runtime the handlers need, for tests. */
export async function registerHandlers(
  ctx: Pick<Plugin.Context, 'rpc' | 'storage'>,
  runtime: HandlerRuntime,
): Promise<() => Promise<void>> {
  const registration = await ctx.rpc.register(MastraOm, handlers(ctx, runtime));
  const unsubscribe = forwardStatus(runtime.status, registration);
  return async () => {
    unsubscribe();
    await registration.dispose();
  };
}

/** The live handlers. Inputs are not checked again here; the host has parsed them (src/host/rpc.ts). */
function handlers(ctx: Pick<Plugin.Context, 'storage'>, runtime: HandlerRuntime): RpcHandlers<typeof MastraOm> {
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

    'settings.set': logged('settings.set', async patch => {
      const view = await settings.set(ctx.storage, patch);
      // Requested values, so the footer moves at once; the next model call of each session
      // replaces them with the effective values after the context-window guard.
      if (hasRequested(runtime.status)) {
        runtime.status.requested({
          ...(patch.messageTokens !== undefined ? { messageTokens: view.values.messageTokens } : {}),
          ...(patch.observationTokens !== undefined ? { observationTokens: view.values.observationTokens } : {}),
        });
      }
      return view;
    }),

    attach: logged('attach', async ({ sessionID }, call) => {
      const { refused } = await startAttach(runtime, sessionID);
      if (refused === undefined) return {};
      return call.error('unavailable', `Memory cannot attach to this session: ${refused}`, { reason: refused });
    }),

    clear: logged('clear', async ({ sessionID }) => {
      await runtime.clearSession(sessionID);
      // Whether the session is managed and which models serve it do not depend on its record.
      const { managed, reason, models } = runtime.status.get(sessionID);
      runtime.status.reset(sessionID);
      runtime.status.set(sessionID, { managed, reason, models });
      return {};
    }),
  };
}

/**
 * Starts attaching and resolves once it has started, or with `refused` when the runtime turned
 * it down. Attaching counts as started at the first progress callback; the package that
 * implements attaching reports progress once before its first batch, as the plans and the
 * `Runtime.attach` contract require. A rejection that comes first is a refusal (with the
 * `unavailable` message) or a failure to start, and the caller hears of either. Later progress
 * goes to `status.attach`; a later failure is recorded as `lastError` and a failure entry,
 * because no caller is waiting any more. The runtime's promise is always handled.
 */
function startAttach(runtime: HandlerRuntime, sessionID: string): Promise<{ refused?: string }> {
  return new Promise((resolve, reject) => {
    let started = false;
    /** Resolves the call once, at the first progress report or the end. */
    const begin = () => {
      if (started) return;
      started = true;
      resolve({});
    };
    Promise.resolve()
      .then(() =>
        runtime.attach(sessionID, (done, total) => {
          runtime.status.set(sessionID, { attach: { done, total } });
          begin();
        }),
      )
      .then(
        () => {
          runtime.status.set(sessionID, { attach: undefined });
          begin();
        },
        (error: unknown) => {
          runtime.status.set(sessionID, { attach: undefined });
          const refused = started ? undefined : unavailableReason(error);
          if (refused !== undefined) {
            started = true;
            resolve({ refused });
            return;
          }
          const message = errorLine(error instanceof Error ? error.message : String(error));
          const at = Date.now();
          runtime.status.set(sessionID, { lastError: { message, at } });
          runtime.status.activity(sessionID, { at, kind: 'failure', text: `Attach failed: ${message}` });
          if (started) {
            warn('Attaching memory to a session failed', error);
            return;
          }
          started = true;
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      )
      .catch((error: unknown) => warn('Recording the end of attaching failed', error));
  });
}

/**
 * Reads the session's record and the Observer's thread metadata. The engine's storage is shared
 * by every engine, so the session's own engine reads it whatever thresholds it runs with.
 */
async function readObservations(runtime: HandlerRuntime, sessionID: string): Promise<Observations> {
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
  return match[1] ?? 'attaching to an existing session is not supported yet';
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
 * say why memory is off. The inert `status.get` answers with `managed: false`, `reason` set to
 * `inert.reason` and `inert.message` in `lastError.message`, which is where the TUI reads it.
 * `attach`, `settings.set` and `clear` answer with the typed `unavailable` error carrying the same
 * message, since nothing they would change applies. The cleanup removes the registration.
 */
export const registerInert: RegisterInert = async (ctx, inert) => {
  const registration = await ctx.rpc.register(MastraOm, inertHandlers(inert));
  return () => registration.dispose();
};

/** The inert handlers; the reason and the message reach the TUI unchanged. */
function inertHandlers({ reason: kind, message }: InertReason): RpcHandlers<typeof MastraOm> {
  // The preset's thresholds, since the options that would override them did not parse.
  const defaults = optionThresholds(optionsSchema.parse(undefined));
  const at = Date.now();
  const text = `Memory is off. ${message}`;
  /** The status every session gets: off, with the reason and the preset thresholds. */
  const status = (sessionID: string): RpcStatus => ({
    ...initialStatus(sessionID),
    reason: kind,
    messageThreshold: defaults.messageTokens,
    observationThreshold: defaults.observationTokens,
    lastError: { message, at },
  });
  return {
    'status.get': async ({ sessionID }) => ({ status: status(sessionID), activity: [] }),
    'observations.get': async ({ sessionID }) => ({ sessionID, observationTokens: 0, generation: 0 }),
    'settings.get': async () => ({ values: defaults, defaults }),
    'settings.set': async (_input, call) => call.error('unavailable', text, { reason: message }),
    attach: async (_input, call) => call.error('unavailable', text, { reason: message }),
    clear: async (_input, call) => call.error('unavailable', text, { reason: message }),
  };
}
