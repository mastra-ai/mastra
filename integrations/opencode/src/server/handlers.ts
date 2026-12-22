import { getThreadOMMetadata } from '@mastra/core/memory';
import { stripObservationGroups } from '@mastra/memory/processors';
import type { Plugin } from '@opencode/plugin';
import type { RpcHandlers, RpcRegistration } from '@opencode/plugin/promise/rpc';
import { optionThresholds, optionsSchema } from '../config.js';
import { MastraOm } from '../rpc.js';
import type { MastraOmRpc, Observations, RpcStatus } from '../rpc.js';
import * as texts from '../texts.js';
import { messageOf, warn } from './log.js';
import type { Project } from './project.js';
import type { Cleanup, Runtime } from './runtime.js';
import { settingsOf } from './settings.js';
import { errorLine, initialStatus } from './status.js';
import { loadConfig, readConfig, recordConfig } from './turn-state.js';

export type HandlerRuntime = Pick<Runtime, 'shared' | 'status' | 'engine' | 'attach' | 'clearSession' | 'session'>;

export interface InertReason {
  reason: Extract<RpcStatus['reason'], 'invalid-options' | 'error'>;
  message: string;
}

// Every location forwards every change, so a client may get one event per location and dedupes
// (`register` in core/src/rpc.ts). The newest registration of a contract answers calls.
export async function registerHandlers(project: Project, runtime: HandlerRuntime): Promise<() => Promise<void>> {
  const registration = await project.ctx.rpc.register(MastraOm, handlers(project, runtime));
  const unsubscribe = forwardStatus(runtime, registration);
  return async () => {
    unsubscribe();
    await registration.dispose();
  };
}

/** A failed send is logged and dropped; the TUI fetches the full status again on mount. */
function forwardStatus(runtime: HandlerRuntime, registration: RpcRegistration<MastraOmRpc>): () => void {
  return runtime.status.subscribe(change => {
    if (change.status !== undefined) {
      void registration.events
        .emit('status.changed', { status: change.status })
        .catch((error: unknown) => warn('Sending a memory status event failed', error));
    }
    if (change.activity !== undefined) {
      void registration.events
        .emit('activity', change.activity)
        .catch((error: unknown) => warn('Sending a memory activity event failed', error));
    }
  });
}

// OpenCode parses input with the method's schema before the handler runs, so it is not checked
// again; a thrown error reaches the caller as `rpc.internal` without its message (core/src/rpc.ts).
function handlers(project: Project, runtime: HandlerRuntime): RpcHandlers<typeof MastraOm> {
  const { ctx } = project;
  const settings = settingsOf(runtime);
  const defaults = optionThresholds(project.options);
  return {
    'status.get': logged('status.get', async ({ sessionID }) => {
      if (!runtime.status.has(sessionID)) await restoreStatus(ctx, runtime, sessionID);
      return { status: runtime.status.get(sessionID, project.key), activity: runtime.status.recent(sessionID) };
    }),

    'observations.get': logged('observations.get', ({ sessionID }) => readObservations(runtime, sessionID)),

    'settings.get': logged('settings.get', async () => {
      await settings.load(ctx.storage, defaults);
      return settings.view(defaults);
    }),

    // Each session's next model call records the new thresholds.
    'settings.set': logged('settings.set', patch => settings.set(ctx.storage, patch, defaults)),

    attach: logged('attach', async ({ sessionID }, call) => {
      const { refused } = await startAttach(runtime, sessionID);
      if (refused === undefined) return {};
      return call.error('unavailable', texts.cannotAttach(refused), { reason: refused });
    }),

    // Under the session mutex, so no step runs half managed. A new `managed` object makes the
    // driver's memo stale; it decides again from the stored value and never takes the session back.
    detach: logged('detach', async ({ sessionID }, call) => {
      const state = runtime.session(sessionID);
      const detached = await state.mutex.run(async () => {
        if ((await loadConfig(runtime, ctx.storage, sessionID)).managed !== true) return false;
        await recordConfig(runtime, ctx.storage, sessionID, { managed: false, reason: 'detached' });
        state.managed = { value: false, reason: 'detached' };
        return true;
      });
      if (detached) return {};
      return call.error('unavailable', texts.DETACH_NOT_MANAGED, { reason: texts.DETACH_NOT_MANAGED });
    }),

    // The session's next model call decides and records it again, unless it was detached.
    clear: logged('clear', async ({ sessionID }) => {
      await runtime.clearSession(sessionID, { keepDetached: true });
      return {};
    }),
  };
}

function startAttach(runtime: HandlerRuntime, sessionID: string): Promise<{ refused?: string }> {
  return new Promise((resolve, reject) => {
    let started = false;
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
          // A refused second attach must not clear the running attach's progress.
          if (started) runtime.status.set(sessionID, { attach: undefined });
          const refused = started ? undefined : unavailableReason(error);
          if (refused !== undefined) {
            started = true;
            resolve({ refused });
            return;
          }
          const message = errorLine(messageOf(error));
          const at = Date.now();
          runtime.status.set(sessionID, { lastError: { message, at } });
          runtime.status.activity(sessionID, { at, kind: 'failure', text: texts.attachFailed(message) });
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

// After a restart: what the session's hooks stored and the record's counts, as one status event.
// Writes nothing else; a hook that records meanwhile wins, since `restore` fills only a missing
// entry.
async function restoreStatus(ctx: Plugin.Context, runtime: HandlerRuntime, sessionID: string): Promise<void> {
  try {
    const config = await readConfig(ctx.storage, sessionID);
    if (Object.keys(config).length === 0) return;
    const record = config.managed ? await runtime.engine(sessionID).getRecord(sessionID) : null;
    runtime.status.restore(sessionID, config, {
      pendingTokens: record?.pendingMessageTokens ?? 0,
      observationTokens: record?.observationTokenCount ?? 0,
      bufferedChunks: record?.bufferedObservationChunks?.length ?? 0,
    });
  } catch (error) {
    warn('Reading the stored memory status failed', error);
  }
}

async function readObservations(runtime: HandlerRuntime, sessionID: string): Promise<Observations> {
  const om = runtime.engine(sessionID);
  const [record, thread] = await Promise.all([
    om.getRecord(sessionID),
    om.getStorage().getThreadById({ threadId: sessionID }),
  ]);
  const metadata = getThreadOMMetadata(thread?.metadata);
  return {
    sessionID,
    // The views show the text a user reads; group tags are for the recall tool.
    ...(record?.activeObservations ? { observations: stripObservationGroups(record.activeObservations) } : {}),
    ...(metadata?.currentTask ? { currentTask: metadata.currentTask } : {}),
    ...(metadata?.suggestedResponse ? { suggestedResponse: metadata.suggestedResponse } : {}),
    observationTokens: record?.observationTokenCount ?? 0,
    generation: record?.generationCount ?? 0,
    ...(record?.updatedAt ? { updatedAt: new Date(record.updatedAt).getTime() } : {}),
  };
}

// Attach refuses with the message `unavailable` or `unavailable: <reason>`.
function unavailableReason(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const match = /^unavailable(?::\s*(.+))?$/s.exec(error.message);
  if (match === null) return undefined;
  return match[1] ?? 'attaching to an existing session is not supported yet';
}

// The host turns a thrown error into `rpc.internal` without its message, so it is logged here.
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
 * Handlers that answer without a runtime: `status.get` with `inert.message` in `lastError.message`,
 * where the TUI reads it; every change with the typed `unavailable` error.
 */
export async function registerInert(ctx: Plugin.Context, inert: InertReason): Promise<Cleanup> {
  const registration = await ctx.rpc.register(MastraOm, inertHandlers(inert));
  return () => registration.dispose();
}

function inertHandlers({ reason: kind, message }: InertReason): RpcHandlers<typeof MastraOm> {
  const defaults = optionThresholds(optionsSchema.parse(undefined));
  const at = Date.now();
  const text = texts.memoryIsOff(message);
  const status = (sessionID: string): RpcStatus => ({
    ...initialStatus(sessionID),
    reason: kind,
    lastError: { message, at },
  });
  return {
    'status.get': async ({ sessionID }) => ({ status: status(sessionID), activity: [] }),
    'observations.get': async ({ sessionID }) => ({ sessionID, observationTokens: 0, generation: 0 }),
    'settings.get': async () => ({ values: defaults, defaults }),
    'settings.set': async (_input, call) => call.error('unavailable', text, { reason: message }),
    attach: async (_input, call) => call.error('unavailable', text, { reason: message }),
    detach: async (_input, call) => call.error('unavailable', text, { reason: message }),
    clear: async (_input, call) => call.error('unavailable', text, { reason: message }),
  };
}
