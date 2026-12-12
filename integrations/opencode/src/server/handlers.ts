import { getThreadOMMetadata } from '@mastra/core/memory';
import { stripObservationGroups } from '@mastra/memory/processors';
import type { Plugin } from '@opencode/plugin';
import type { RpcHandlers, RpcRegistration } from '@opencode/plugin/promise/rpc';
import { optionThresholds, optionsSchema } from '../config.js';
import type { Thresholds } from '../config.js';
import { MastraOm } from '../rpc.js';
import type { MastraOmRpc, Observations, RpcStatus } from '../rpc.js';
import * as texts from '../texts.js';
import { nextModels } from './agents.js';
import { messageOf, warn } from './log.js';
import { sessionThresholds } from './project.js';
import type { Project } from './project.js';
import type { Cleanup, Runtime } from './runtime.js';
import { settingsOf } from './settings.js';
import { errorLine, hasManagedSessions, initialStatus } from './status.js';
import { readFlags } from './turn-state.js';
import { tooSmallStatus } from './turn.js';

export type HandlerRuntime = Pick<
  Runtime,
  'shared' | 'status' | 'engine' | 'attach' | 'clearSession' | 'projectFor' | 'session'
>;

export interface InertReason {
  reason: Extract<RpcStatus['reason'], 'invalid-options' | 'error'>;
  message: string;
}

// Every location forwards every change, so a client may get one event per location and dedupes
// (`register` in core/src/rpc.ts). The newest registration of a contract answers calls.
export async function registerHandlers(project: Project, runtime: HandlerRuntime): Promise<() => Promise<void>> {
  const registration = await project.ctx.rpc.register(MastraOm, handlers(project, runtime));
  const unsubscribe = forwardStatus(project, runtime, registration);
  return async () => {
    unsubscribe();
    await registration.dispose();
  };
}

/** A failed send is logged and dropped; the TUI fetches the full status again on mount. */
function forwardStatus(
  project: Project,
  runtime: HandlerRuntime,
  registration: RpcRegistration<MastraOmRpc>,
): () => void {
  return runtime.status.subscribe(change => {
    // Clients do not filter by location: an enabled project's session would read as disabled.
    if (change.status !== undefined && project.options.enabled) {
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

// The shared status may be another, enabled project's; a disabled location shows the session off
// without touching it, so re-enabling brings it back as it was.
function locationStatus(project: Project, status: RpcStatus): RpcStatus {
  if (project.options.enabled) return status;
  const { attach: _attach, lastError: _lastError, ...kept } = status;
  return { ...kept, managed: false, reason: 'disabled', phase: 'idle' };
}

// OpenCode parses input with the method's schema before the handler runs, so it is not checked
// again; a thrown error reaches the caller as `rpc.internal` without its message (core/src/rpc.ts).
function handlers(project: Project, runtime: HandlerRuntime): RpcHandlers<typeof MastraOm> {
  const { ctx } = project;
  const settings = settingsOf(runtime);
  const defaults = optionThresholds(project.options);
  return {
    'status.get': logged('status.get', async ({ sessionID }) => {
      // Until the engine reports, the footer needs thresholds to divide by.
      const known = runtime.status.get(sessionID);
      const next = known.messageThreshold
        ? { messageTokens: known.messageThreshold, observationTokens: known.observationThreshold }
        : project.options.enabled
          ? await nextThresholds(project, runtime, sessionID)
          : undefined;
      // Too small for memory: the footer still divides by the thresholds of an unknown window.
      const values = next ?? (await sessionThresholds(runtime, project, sessionID, undefined))!;
      await storedStatus(project, runtime, sessionID, values, next === undefined);
      const status = runtime.status.get(sessionID);
      return {
        status: locationStatus(project, {
          ...status,
          messageThreshold: status.messageThreshold || values.messageTokens,
          observationThreshold: status.observationThreshold || values.observationTokens,
        }),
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
      // This project's sessions get the thresholds their next model call will use; another
      // project's keep theirs until that call, since their defaults are that project's options.
      if (hasManagedSessions(runtime.status)) {
        const mine = runtime.status.managedSessions().filter(sessionID => runtime.projectFor(sessionID) === project);
        await Promise.all(
          mine.map(async sessionID => {
            const next = await nextThresholds(project, runtime, sessionID);
            const { messageThreshold, observationThreshold } = runtime.status.get(sessionID);
            if (next === undefined) return;
            if (messageThreshold === next.messageTokens && observationThreshold === next.observationTokens) return;
            runtime.status.set(sessionID, {
              messageThreshold: next.messageTokens,
              observationThreshold: next.observationTokens,
            });
          }),
        );
      }
      return view;
    }),

    attach: logged('attach', async ({ sessionID }, call) => {
      const { refused } = await startAttach(runtime, sessionID);
      if (refused === undefined) return {};
      return call.error('unavailable', texts.cannotAttach(refused), { reason: refused });
    }),

    clear: logged('clear', async ({ sessionID }) => {
      await runtime.clearSession(sessionID);
      const { managed, reason, models, messageThreshold, observationThreshold, lastError } =
        runtime.status.get(sessionID);
      runtime.status.reset(sessionID);
      runtime.status.set(sessionID, {
        managed,
        reason,
        models,
        messageThreshold,
        observationThreshold,
        ...(reason === 'error' ? { lastError } : {}),
      });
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

const undecided = (runtime: HandlerRuntime, sessionID: string) => {
  const { managed, reason } = runtime.status.get(sessionID);
  return !managed && reason === undefined;
};

/**
 * Status lives in memory, so after a restart a session reads as off until its next request. Reads
 * back what is stored instead, without running the engine: flags, record, the thresholds and the
 * models the next request would use, published as one status event. `tooSmall`: the session's
 * model cannot hold memory, so it is off, as the driver reports it (turn.ts `reportWindow`).
 */
async function storedStatus(
  project: Project,
  runtime: HandlerRuntime,
  sessionID: string,
  thresholds: Thresholds,
  tooSmall: boolean,
): Promise<void> {
  const { ctx } = project;
  if (!project.options.enabled || !undecided(runtime, sessionID)) return;
  try {
    const flags = await readFlags(ctx.storage, sessionID);
    if (flags === undefined) return;
    const record = flags.managed ? await runtime.engine(sessionID).getRecord(sessionID) : null;
    const fill = flags.managed || flags.reason === 'backlog';
    const models = fill ? await nextModels(ctx, runtime, sessionID) : runtime.status.get(sessionID).models;
    // A request that started meanwhile decides and reports for itself.
    if (!undecided(runtime, sessionID)) return;
    // The session's own project, never a client of another one asking about it.
    const owner = await ctx.session.get({ sessionID }).then(
      session => session.location?.directory,
      () => undefined,
    );
    if (owner === ctx.location.directory) runtime.session(sessionID).project ??= project;
    runtime.status.set(sessionID, {
      managed: flags.managed,
      reason: flags.reason,
      pendingTokens: record?.pendingMessageTokens ?? 0,
      observationTokens: record?.observationTokenCount ?? 0,
      bufferedChunks: record?.bufferedObservationChunks?.length ?? 0,
      messageThreshold: thresholds.messageTokens,
      observationThreshold: thresholds.observationTokens,
      models,
      ...(tooSmall && flags.managed ? tooSmallStatus() : {}),
    });
  } catch (error) {
    warn('Reading the stored memory status failed', error);
  }
}

/** The thresholds the driver will compute for the session's model; undefined when it is too small. */
async function nextThresholds(
  project: Project,
  runtime: HandlerRuntime,
  sessionID: string,
): Promise<Thresholds | undefined> {
  const model = await project.ctx.session.get({ sessionID }).then(
    session => session.model,
    () => undefined,
  );
  return sessionThresholds(runtime, project, sessionID, model);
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
  const text = texts.memoryIsOff(message);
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
