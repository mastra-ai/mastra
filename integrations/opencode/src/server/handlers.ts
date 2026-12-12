import { getThreadOMMetadata } from '@mastra/core/memory';
import { stripObservationGroups } from '@mastra/memory/processors';
import type { Plugin } from '@opencode/plugin';
import type { RpcHandlers, RpcRegistration } from '@opencode/plugin/promise/rpc';
import { optionThresholds, optionsSchema } from '../config.js';
import type { Thresholds } from '../config.js';
import { MastraOm } from '../rpc.js';
import type { MastraOmRpc, Observations, RpcStatus } from '../rpc.js';
import { modelLabel, resolveRoleModel } from './agents.js';
import { messageOf, warn } from './log.js';
import type { Cleanup, Runtime } from './runtime.js';
import { guardThresholds, modelLimit, settingsOf } from './settings.js';
import { errorLine, hasRequested, initialStatus } from './status.js';
import type { StatusStore } from './status.js';
import { readFlags } from './turn-state.js';
import { TOO_SMALL_MESSAGE } from './turn.js';

export type HandlerRuntime = Pick<Runtime, 'options' | 'shared' | 'status' | 'engine' | 'attach' | 'clearSession'>;

export interface InertReason {
  reason: Extract<RpcStatus['reason'], 'invalid-options' | 'error'>;
  message: string;
}

// Every location forwards every change, so a client may get one event per location and dedupes
// (`register` in core/src/rpc.ts). The newest registration of a contract answers calls.
export async function registerHandlers(ctx: Plugin.Context, runtime: HandlerRuntime): Promise<() => Promise<void>> {
  const registration = await ctx.rpc.register(MastraOm, handlers(ctx, runtime));
  const unsubscribe = forwardStatus(runtime.status, registration);
  return async () => {
    unsubscribe();
    await registration.dispose();
  };
}

/** A failed send is logged and dropped; the TUI fetches the full status again on mount. */
function forwardStatus(status: StatusStore, registration: RpcRegistration<MastraOmRpc>): () => void {
  return status.subscribe(change => {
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
function handlers(ctx: Plugin.Context, runtime: HandlerRuntime): RpcHandlers<typeof MastraOm> {
  const settings = settingsOf(runtime);
  const defaults = optionThresholds(runtime.options);
  return {
    'status.get': logged('status.get', async ({ sessionID }) => {
      await storedStatus(ctx, runtime, sessionID);
      const status = runtime.status.get(sessionID);
      // Until the engine reports, the footer needs thresholds to divide by.
      const requested = await settings.load(ctx.storage, defaults);
      const guard = status.messageThreshold ? undefined : await guarded(ctx, sessionID, requested);
      const values = guard ?? requested;
      // What the driver reports at the next request on a window too small (turn.ts `reportWindow`).
      const tooSmall = {
        managed: false,
        reason: 'error' as const,
        lastError: { message: TOO_SMALL_MESSAGE, at: Date.now() },
      };
      return {
        status: {
          ...status,
          ...(guard === null && status.managed ? tooSmall : {}),
          messageThreshold: status.messageThreshold || values.messageTokens,
          observationThreshold: status.observationThreshold || values.observationTokens,
        },
        activity: runtime.status.recent(sessionID),
      };
    }),

    'observations.get': logged('observations.get', ({ sessionID }) => readObservations(runtime, sessionID)),

    'settings.get': logged('settings.get', async () => {
      await settings.load(ctx.storage, defaults);
      return settings.view(defaults);
    }),

    'settings.set': logged('settings.set', async patch => {
      const view = await settings.set(ctx.storage, patch, defaults);
      // Requested values; each session's next model call replaces them with the guarded ones. A
      // reset is left to that call: the default depends on each session's project.
      const kept = (key: keyof typeof patch) => patch[key] !== undefined && view.values[key] !== view.defaults[key];
      if (hasRequested(runtime.status)) {
        runtime.status.requested({
          ...(kept('messageTokens') ? { messageTokens: view.values.messageTokens } : {}),
          ...(kept('observationTokens') ? { observationTokens: view.values.observationTokens } : {}),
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
      const { managed, reason, models } = runtime.status.get(sessionID);
      runtime.status.reset(sessionID);
      runtime.status.set(sessionID, { managed, reason, models });
      return {};
    }),
  };
}

// Started means the first progress callback; `Runtime.attach` reports once before its first batch.
// A rejection before that reaches the caller, a later one goes to `lastError` and the activity.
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
          runtime.status.set(sessionID, { attach: undefined });
          const refused = started ? undefined : unavailableReason(error);
          if (refused !== undefined) {
            started = true;
            resolve({ refused });
            return;
          }
          const message = errorLine(messageOf(error));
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

const undecided = (runtime: HandlerRuntime, sessionID: string) => {
  const { managed, reason } = runtime.status.get(sessionID);
  return !managed && reason === undefined;
};

/**
 * Status lives in memory, so after a restart a session reads as off until its next request. Reads
 * back what is stored instead, without running the engine: flags and record. A role with no model
 * yet shows the one its next call would pick, so the rows read the same before and after a restart.
 */
async function storedStatus(ctx: Plugin.Context, runtime: HandlerRuntime, sessionID: string): Promise<void> {
  if (!runtime.options.enabled) return;
  try {
    const flags = undecided(runtime, sessionID) ? await readFlags(ctx.storage, sessionID) : undefined;
    const record = flags?.managed ? await runtime.engine(sessionID).getRecord(sessionID) : null;
    const managed = flags?.managed ?? runtime.status.get(sessionID).managed;
    const empty = (['observer', 'reflector'] as const).filter(
      role => managed && runtime.status.get(sessionID).models[role] === '',
    );
    const labels = await Promise.all(
      empty.map(role =>
        resolveRoleModel(ctx, role, sessionID).then(
          resolved => modelLabel(resolved.ref),
          () => '',
        ),
      ),
    );
    // A model a real call reported meanwhile wins over the resolved one.
    const models = { ...runtime.status.get(sessionID).models };
    empty.forEach((role, index) => (models[role] ||= labels[index] ?? ''));
    if (flags !== undefined && undecided(runtime, sessionID)) {
      runtime.status.set(sessionID, {
        managed: flags.managed,
        reason: flags.reason,
        pendingTokens: record?.pendingMessageTokens ?? 0,
        observationTokens: record?.observationTokenCount ?? 0,
        bufferedChunks: record?.bufferedObservationChunks?.length ?? 0,
        models,
      });
    } else if (labels.some(label => label !== '')) {
      runtime.status.set(sessionID, { models });
    }
  } catch (error) {
    warn('Reading the stored memory status failed', error);
  }
}

/** The driver's context-window guard for the session's model: undefined when unknown, null when too small. */
async function guarded(
  ctx: Plugin.Context,
  sessionID: string,
  requested: Thresholds,
): Promise<Thresholds | null | undefined> {
  try {
    const model = (await ctx.session.get({ sessionID })).model;
    return model === undefined ? undefined : (guardThresholds(requested, await modelLimit(ctx, model)) ?? null);
  } catch {
    return undefined;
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
 * Handlers that answer without a runtime. `status.get` answers `managed: false`, `reason` set to
 * `inert.reason` and `inert.message` in `lastError.message`, which is where the TUI reads it.
 * `attach`, `settings.set` and `clear` answer the typed `unavailable` error.
 */
export async function registerInert(ctx: Plugin.Context, inert: InertReason): Promise<Cleanup> {
  const registration = await ctx.rpc.register(MastraOm, inertHandlers(inert));
  return () => registration.dispose();
}

function inertHandlers({ reason: kind, message }: InertReason): RpcHandlers<typeof MastraOm> {
  const defaults = optionThresholds(optionsSchema.parse(undefined));
  const at = Date.now();
  const text = `Memory is off. ${message}`;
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
