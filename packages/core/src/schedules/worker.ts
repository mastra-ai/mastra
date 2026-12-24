import type { AgentSignal, AgentSignalIfIdleOptions } from '../agent/types';
import type { Event, EventCallback } from '../events/types';
import type { Mastra } from '../mastra';
import { resolveAgentById } from '../mastra/resolve-agent';
import { RequestContext } from '../request-context';
import type { ScheduleTarget } from '../storage/domains/schedules/base';
import { waitMs } from '../utils/test-waits';
import { assertDrainTimeout } from '../worker/drain-timeout';
import { PullTransport } from '../worker/transport/pull-transport';
import type { WorkerTransport } from '../worker/transport/transport';
import { MastraWorker } from '../worker/worker';
import type { WorkerDeps, WorkerStopOptions } from '../worker/worker';
import { parseFsAgentScheduleRowId } from './define';
import type {
  ScheduleEffective,
  ScheduleHooks,
  ScheduleIfIdle,
  SchedulePrepareResult,
  ScheduleRunStatus,
  ScheduleTriggerInfo,
} from './types';

/** PubSub topic on which the scheduler publishes `agent-schedule.fire` events. */
export const TOPIC_AGENT_SCHEDULES = 'agent-schedules';

const DEFAULT_GROUP = 'mastra-agent-schedules';
/** Matches PullTransport's default so both subscription modes drain for the same time. */
const DEFAULT_DRAIN_TIMEOUT_MS = 5_000;

export interface AgentScheduleWorkerConfig {
  group?: string;
}

export interface AgentScheduleFireEventData {
  scheduleId: string;
  claimId: string;
  scheduledFireAt: number;
  target: Extract<ScheduleTarget, { type: 'agent' }>;
  /** Defaults to `'schedule-fire'`. `'manual'` for fire-now invocations. */
  triggerKind?: 'schedule-fire' | 'manual';
  /** True when the fired schedule is a one-off (`runAt`) schedule. */
  oneOff?: boolean;
}

/**
 * Consumes `agent-schedule.fire` events published by the scheduler and runs
 * the configured agent — either by `sendSignal` (threaded) or
 * `agent.generate` (threadless). Mirrors `OrchestrationWorker`'s
 * subscribe-on-start / unsubscribe-on-stop lifecycle.
 *
 * Records the schedule trigger after dispatching so the trigger row
 * carries the agent's runId (not just the scheduler's claim id),
 * letting the UI link triggers to real agent runs.
 */
export class AgentScheduleWorker extends MastraWorker {
  readonly name = 'agent-schedule';

  #config: AgentScheduleWorkerConfig;
  #transport?: WorkerTransport;
  #pushCb?: EventCallback;
  // Push-mode dispatches that have not settled yet. stop() waits for these
  // (bounded) so a fire mid-dispatch is not abandoned.
  #pushInFlight = new Set<Promise<void>>();
  #running = false;

  constructor(config: AgentScheduleWorkerConfig = {}) {
    super();
    this.#config = config;
  }

  async init(deps: WorkerDeps): Promise<void> {
    await super.init(deps);

    if (!deps.mastra) {
      throw new Error('AgentScheduleWorker requires Mastra instance');
    }
  }

  async start(): Promise<void> {
    if (this.#running) return;
    if (!this.deps) throw new Error('AgentScheduleWorker: call init() before start()');

    // Push-only pubsubs (EventEmitter, UnixSocketPubSub) don't support the
    // grouped pull subscription a PullTransport requires. They deliver every
    // event to every in-process subscriber, so subscribe directly without a
    // group — mirroring how Mastra.startWorkers handles workflow events for
    // push-only transports instead of running the pull-based worker.
    const modes = this.deps.pubsub.supportedModes ?? ['pull'];
    if (!modes.includes('pull')) {
      const cb: EventCallback = (event, ack, nack) => {
        const inFlight = this.#handleEvent(event, ack, nack);
        this.#pushInFlight.add(inFlight);
        void inFlight.finally(() => this.#pushInFlight.delete(inFlight));
      };
      this.#pushCb = cb;
      await this.deps.pubsub.subscribe(TOPIC_AGENT_SCHEDULES, cb);
      this.#running = true;
      return;
    }

    const group = this.#config.group ?? DEFAULT_GROUP;
    this.#transport = new PullTransport({
      pubsub: this.deps.pubsub,
      group,
      topic: TOPIC_AGENT_SCHEDULES,
      logger: this.deps.logger,
    });

    await this.#transport.start({
      route: (event, ack, nack) => this.#handleEvent(event, ack, nack),
    });

    this.#running = true;
  }

  async stop(options?: WorkerStopOptions): Promise<void> {
    if (!this.#running) return;
    // Validate before touching lifecycle state so a rejected stop() leaves the worker running and stoppable.
    const drainTimeout = assertDrainTimeout(
      options?.drainTimeout ?? waitMs(DEFAULT_DRAIN_TIMEOUT_MS, 50),
      'AgentScheduleWorker.stop()',
    );
    try {
      if (this.#transport) {
        await this.#transport.stop(options);
        this.#transport = undefined;
      }
      if (this.#pushCb && this.deps) {
        const deadline = Date.now() + drainTimeout;
        await this.deps.pubsub.unsubscribe(TOPIC_AGENT_SCHEDULES, this.#pushCb);
        this.#pushCb = undefined;
        await this.#drainPushInFlight(Math.max(0, deadline - Date.now()));
      }
    } finally {
      this.#running = false;
    }
  }

  get isRunning(): boolean {
    return this.#running;
  }

  async #drainPushInFlight(drainTimeout: number): Promise<void> {
    if (this.#pushInFlight.size === 0) return;
    const pending = this.#pushInFlight.size;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      const timedOut = await Promise.race([
        Promise.allSettled([...this.#pushInFlight]).then(() => false),
        new Promise<boolean>(resolve => {
          timeoutHandle = setTimeout(() => resolve(true), drainTimeout);
        }),
      ]);
      if (timedOut) {
        this.deps?.logger?.warn(
          `AgentScheduleWorker: stop() timed out after ${drainTimeout}ms waiting for ${pending} in-flight schedule fire(s)`,
        );
      }
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }

  async #handleEvent(event: Event, ack?: () => Promise<void>, nack?: () => Promise<void>): Promise<void> {
    if (event.type !== 'agent-schedule.fire') {
      // Not ours — ack and ignore.
      await ack?.();
      return;
    }

    const mastra = this.mastra!;
    const payload = event.data as AgentScheduleFireEventData;
    try {
      await this.#dispatch(mastra, payload);
      await ack?.();
    } catch (err) {
      this.deps?.logger?.error('AgentScheduleWorker: error processing agent-schedule.fire', {
        scheduleId: payload?.scheduleId,
        claimId: payload?.claimId,
        error: err,
      });
      await nack?.();
    }
  }

  async #dispatch(mastra: Mastra, data: AgentScheduleFireEventData): Promise<void> {
    const { scheduleId, claimId, scheduledFireAt, target } = data;
    const actualFireAt = Date.now();

    const result = await executeAgentSchedule(mastra, scheduleId, target, {
      triggerKind: data.triggerKind ?? 'schedule-fire',
      oneOff: data.oneOff,
      firedAt: new Date(actualFireAt),
      logger: this.deps?.logger,
    });

    await this.#recordTrigger({
      scheduleId,
      claimId,
      scheduledFireAt,
      actualFireAt,
      outcome: result.outcome,
      runId: result.runId,
      error: result.reason,
      triggerKind: data.triggerKind ?? 'schedule-fire',
    });
  }

  async #recordTrigger(args: {
    scheduleId: string;
    claimId: string;
    scheduledFireAt: number;
    actualFireAt: number;
    outcome: ScheduleTriggerOutcome;
    runId?: string;
    error?: string;
    triggerKind: 'schedule-fire' | 'manual';
  }): Promise<void> {
    const store = await this.deps?.storage.getStore('schedules');
    if (!store) return;
    try {
      await store.recordTrigger({
        scheduleId: args.scheduleId,
        runId: args.runId ?? args.claimId,
        scheduledFireAt: args.scheduledFireAt,
        actualFireAt: args.actualFireAt,
        outcome: args.outcome,
        error: args.error,
        triggerKind: args.triggerKind,
      });
    } catch (err) {
      this.deps?.logger?.error('AgentScheduleWorker: failed to record trigger', {
        scheduleId: args.scheduleId,
        claimId: args.claimId,
        error: err,
      });
    }
  }
}

/** Outcome union written to the schedule trigger row for an agent-schedule fire. */
export type ScheduleTriggerOutcome =
  | 'succeeded'
  | 'delivered'
  | 'persisted'
  | 'discarded'
  | 'skipped'
  | 'aborted'
  | 'failed';

/**
 * Best-effort delete of the schedule row. Self-clean is best-effort —
 * an explicit `schedules.delete()` may have raced us. Swallow errors.
 */
async function selfClean(mastra: Mastra, scheduleId: string): Promise<void> {
  try {
    const store = await mastra.getStorage()?.getStore('schedules');
    if (!store) return;
    await store.deleteSchedule(scheduleId);
  } catch (error) {
    mastra.getLogger?.()?.debug?.('agent-schedule self-clean failed', { scheduleId, error });
  }
}

type LooseLogger = {
  error?: (message: string, ...args: any[]) => void;
  debug?: (message: string, ...args: any[]) => void;
};

/** Optional context the `AgentScheduleWorker` passes to `executeAgentSchedule`. */
export interface ExecuteAgentScheduleContext {
  triggerKind?: 'schedule-fire' | 'manual';
  oneOff?: boolean;
  firedAt?: Date;
  logger?: LooseLogger;
}

/**
 * Resolves the agent, runs the user `prepare` hook (if any), applies
 * idle filters, and either `sendSignal`s into the target
 * thread or runs `agent.generate`. The returned `runId` is the agent
 * run id from the SDK call (when a run was actually started), suitable
 * for trigger-row linkability.
 *
 * `outcome` is the final outcome for the schedule trigger row and is
 * also the one that drove the `onFinish`/`onError`/`onAbort` hook
 * selection. `status` is retained for back-compat with existing tests.
 */
export async function executeAgentSchedule(
  mastra: Mastra,
  scheduleId: string,
  target: Extract<ScheduleTarget, { type: 'agent' }>,
  ctx: ExecuteAgentScheduleContext = {},
): Promise<{ status: ScheduleRunStatus; outcome: ScheduleTriggerOutcome; reason?: string; runId?: string }> {
  const { agentId } = target;
  const trigger: ScheduleTriggerInfo = {
    kind: ctx.triggerKind === 'manual' ? 'manual' : ctx.oneOff ? 'once' : 'cron',
    firedAt: ctx.firedAt ?? new Date(),
  };
  const log = ctx.logger ?? mastra.getLogger?.();

  // A file-based schedule runs on the agent that declares it. Its id alone is
  // ambiguous when several registered agents share one.
  const fsOwner = mastra.__getFsAgentScheduleOwner?.(scheduleId);
  const resolved = fsOwner ? { status: 'found' as const, agent: fsOwner } : await resolveAgentById(mastra, agentId);
  if (resolved.status === 'error') {
    // A transient editor/storage failure does not prove the agent was
    // removed. Preserve the schedule so a later fire can retry resolution.
    log?.error?.('Failed to resolve stored agent for schedule', { scheduleId, agentId, error: resolved.error });
    return {
      status: 'agent-missing',
      outcome: 'failed',
      reason: `failed to resolve agent "${agentId}"`,
    };
  }
  if (resolved.status === 'missing') {
    // Confirmed miss: both the registry and the editor agree the agent is
    // gone, so the schedule row is safe to reclaim.
    await selfClean(mastra, scheduleId);
    return {
      status: 'agent-missing',
      outcome: 'failed',
      reason: `agent "${agentId}" no longer registered`,
    };
  }
  const agent = resolved.agent;

  const hooks =
    (
      mastra as unknown as {
        __getScheduleHooks?: () => ScheduleHooks | null | undefined;
      }
    ).__getScheduleHooks?.() ?? undefined;

  // Build a partial `AgentSchedule` view for hook contexts. Best-effort —
  // pulls from the live schedule row when hooks are configured (so they see
  // fresh fields), otherwise a cheap projection from the event target. The
  // ref is only ever passed to hooks, so hookless fires skip the extra
  // storage round-trip entirely.
  const scheduleRef = hooks
    ? await loadScheduleRef(mastra, scheduleId, target, log)
    : scheduleRefFromTarget(scheduleId, target);

  // 1. Prepare stages. Each may return overrides to merge, `null` to skip the
  // fire, or nothing to leave the parameters alone — so they run through one
  // loop rather than repeating the same merge/skip/error handling per stage.
  //
  // A handler-mode file-based schedule (`schedules/*.ts` exporting a handler
  // instead of a prompt) is just the first such stage. Handlers are functions,
  // so they can't live on the JSON schedule row; Mastra resolves them
  // in-process by row id. The Mastra-level `prepare` hook runs after, giving it
  // the last word.
  const fsHandler = mastra.__getFsAgentScheduleHandler?.(scheduleId);

  const prepareStages: Array<() => Promise<SchedulePrepareResult | null | undefined | void>> = [];
  if (fsHandler) {
    prepareStages.push(() =>
      Promise.resolve(
        fsHandler({
          mastra,
          agentId,
          scheduleId,
          key: parseFsAgentScheduleRowId(scheduleId)?.key ?? scheduleId,
          trigger,
        }),
      ),
    );
  }
  if (hooks?.prepare) {
    prepareStages.push(() => Promise.resolve(hooks.prepare!({ mastra, agentId, schedule: scheduleRef, trigger })));
  }

  let effective: ScheduleEffective = buildEffectiveFromTarget(target);
  for (const stage of prepareStages) {
    let result: SchedulePrepareResult | null | undefined | void;
    try {
      result = await stage();
    } catch (err) {
      await safeHookCall(log, () =>
        hooks?.onError?.({
          mastra,
          agentId,
          schedule: scheduleRef,
          trigger,
          phase: 'prepare',
          error: err instanceof Error ? err : new Error(String(err)),
          effective,
        }),
      );
      return {
        status: 'invalid-input',
        outcome: 'failed',
        reason: err instanceof Error ? err.message : String(err),
      };
    }

    if (result === null) {
      // The stage explicitly asked to skip this fire.
      await safeHookCall(log, () =>
        hooks?.onFinish?.({
          mastra,
          agentId,
          schedule: scheduleRef,
          trigger,
          outcome: 'skipped',
          effective,
        }),
      );
      return { status: 'fired', outcome: 'skipped' };
    }

    effective = mergeEffective(effective, result ?? undefined);
  }

  // 2. Handler-mode rows persist an empty prompt because the handler supplies
  // it. If nothing filled it in, firing would send the agent an empty message,
  // so fail loud with a reason that names the cause instead.
  //
  // Scoped to handler-mode fires on purpose: rows from other sources always
  // carry a prompt, and widening this would silently change how pre-existing
  // schedules behave.
  if (fsHandler && (typeof effective.prompt !== 'string' || effective.prompt.trim() === '')) {
    const reason = 'handler returned no prompt and the schedule has no stored prompt';
    await safeHookCall(log, () =>
      hooks?.onError?.({
        mastra,
        agentId,
        schedule: scheduleRef,
        trigger,
        phase: 'prepare',
        error: new Error(reason),
        effective,
      }),
    );
    return { status: 'invalid-input', outcome: 'failed', reason };
  }

  // Run-level marker carried on the signal / agent run so consumers
  // (typing status, UI badges) can detect that this run was
  // schedule-driven.
  const scheduleRunMeta = {
    scheduleId,
    ...(effective.threadId ? { threadId: effective.threadId } : {}),
  };

  // 3. threaded vs threadless
  if (effective.threadId) {
    if (!effective.resourceId) {
      const reason = 'resourceId required when threadId is set';
      await safeHookCall(log, () =>
        hooks?.onError?.({
          mastra,
          agentId,
          schedule: scheduleRef,
          trigger,
          phase: 'run',
          error: new Error(reason),
          effective,
        }),
      );
      return { status: 'invalid-input', outcome: 'failed', reason };
    }

    const memory = await agent.getMemory();
    if (memory) {
      const thread = await memory.getThreadById({ threadId: effective.threadId });
      if (!thread) {
        await selfClean(mastra, scheduleId);
        const reason = `thread "${effective.threadId}" not found`;
        await safeHookCall(log, () =>
          hooks?.onError?.({
            mastra,
            agentId,
            schedule: scheduleRef,
            trigger,
            phase: 'run',
            error: new Error(reason),
            effective,
          }),
        );
        return { status: 'thread-missing', outcome: 'failed', reason };
      }
    }

    let signalResult;
    try {
      const signalType = effective.signalType ?? 'notification';
      const signalBase = {
        tagName: effective.tagName ?? 'schedule',
        contents: effective.prompt,
        ...(effective.attributes ? { attributes: effective.attributes } : {}),
        providerOptions: mergeProviderOptions(effective.providerOptions, scheduleRunMeta),
      };
      const signal: AgentSignal =
        signalType === 'state' ? { ...signalBase, type: 'state' } : { ...signalBase, type: signalType };
      signalResult = agent.sendSignal(signal, {
        resourceId: effective.resourceId,
        threadId: effective.threadId,
        ...(effective.ifActive ? { ifActive: effective.ifActive } : {}),
        ...(effective.ifIdle ? { ifIdle: buildIfIdleOptions(effective.ifIdle) } : {}),
      });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      await safeHookCall(log, () =>
        hooks?.onError?.({
          mastra,
          agentId,
          schedule: scheduleRef,
          trigger,
          phase: 'run',
          error,
          effective,
        }),
      );
      return { status: 'invalid-input', outcome: 'failed', reason: error.message };
    }

    // The signal runtime resolves `accepted` at routing-decision time with the
    // concrete action it took. It only *rejects* when the signal could not be
    // routed at all (e.g. a misconfigured agent) — generation errors on a woken
    // run surface through the run's own stream, never by rejecting here.
    let settled;
    try {
      settled = await signalResult.accepted;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      await safeHookCall(log, () =>
        hooks?.onError?.({
          mastra,
          agentId,
          schedule: scheduleRef,
          trigger,
          phase: 'run',
          error,
          effective,
        }),
      );
      return { status: 'invalid-input', outcome: 'failed', reason: error.message };
    }

    const action = settled.action;
    // `runId` is present on `wake`/`deliver`/`blocked` — the actions that reference a
    // concrete agent run. `persist`/`discard` never produce a run id.
    const runId = 'runId' in settled ? settled.runId : undefined;

    if (action === 'deliver') {
      await safeHookCall(log, () =>
        hooks?.onFinish?.({
          mastra,
          agentId,
          schedule: scheduleRef,
          trigger,
          outcome: 'delivered',
          runId,
          joinedExistingRun: true,
          effective,
        }),
      );
      return { status: 'signal-accepted', outcome: 'delivered', runId };
    }
    if (action === 'persist') {
      // Wait briefly for persist write so the trigger row reflects the truth.
      if (signalResult.persisted) {
        try {
          await signalResult.persisted;
        } catch {
          // Persist write failure is surfaced via the signal's own machinery.
        }
      }
      await safeHookCall(log, () =>
        hooks?.onFinish?.({
          mastra,
          agentId,
          schedule: scheduleRef,
          trigger,
          outcome: 'persisted',
          runId,
          effective,
        }),
      );
      return { status: 'signal-accepted', outcome: 'persisted', runId };
    }
    if (action === 'discard') {
      await safeHookCall(log, () =>
        hooks?.onFinish?.({
          mastra,
          agentId,
          schedule: scheduleRef,
          trigger,
          outcome: 'discarded',
          runId,
          effective,
        }),
      );
      return { status: 'signal-accepted', outcome: 'discarded', runId };
    }

    if (action === 'blocked') {
      // The thread was suspended and could not accept an idle wake. Nothing ran
      // and nothing was stored; report as skipped so the trigger row is truthful.
      await safeHookCall(log, () =>
        hooks?.onFinish?.({
          mastra,
          agentId,
          schedule: scheduleRef,
          trigger,
          outcome: 'skipped',
          runId,
          effective,
        }),
      );
      return { status: 'skipped-thread-blocked', outcome: 'skipped', runId };
    }

    // action === 'wake' — a new run was started for this signal. The thread-stream
    // runtime drives the run's stream to completion on its own (so the active-run
    // record and thread lease release without requiring a consumer here); the
    // schedule fire is fire-and-forget for trigger-row purposes.
    await safeHookCall(log, () =>
      hooks?.onFinish?.({
        mastra,
        agentId,
        schedule: scheduleRef,
        trigger,
        outcome: 'succeeded',
        runId,
        effective,
      }),
    );
    return { status: 'signal-accepted', outcome: 'succeeded', runId };
  }

  // 4. threadless path: agent.generate
  try {
    const result = await agent.generate(effective.prompt, {
      providerOptions: mergeProviderOptions(effective.providerOptions, scheduleRunMeta),
    });
    const runId = extractRunId(result);
    await safeHookCall(log, () =>
      hooks?.onFinish?.({
        mastra,
        agentId,
        schedule: scheduleRef,
        trigger,
        outcome: 'succeeded',
        runId,
        result: extractRunSnapshot(result),
        effective,
      }),
    );
    return { status: 'fired', outcome: 'succeeded', runId };
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    if (isAbortError(error)) {
      await safeHookCall(log, () =>
        hooks?.onAbort?.({
          mastra,
          agentId,
          schedule: scheduleRef,
          trigger,
          runId: extractRunId(error) ?? scheduleId,
          effective,
        }),
      );
      return { status: 'fired', outcome: 'aborted' };
    }
    await safeHookCall(log, () =>
      hooks?.onError?.({
        mastra,
        agentId,
        schedule: scheduleRef,
        trigger,
        phase: 'run',
        error,
        effective,
      }),
    );
    return { status: 'invalid-input', outcome: 'failed', reason: error.message };
  }
}

function buildEffectiveFromTarget(target: Extract<ScheduleTarget, { type: 'agent' }>): ScheduleEffective {
  return {
    threadId: target.threadId,
    resourceId: target.resourceId,
    prompt: target.prompt,
    signalType: target.signalType,
    tagName: target.tagName,
    attributes: target.attributes,
    providerOptions: target.providerOptions,
    ifActive: target.ifActive,
    ifIdle: target.ifIdle,
  };
}

/**
 * Maps the stored, JSON-safe `ifIdle` config onto the signal API's
 * `AgentSignalIfIdleOptions`, rehydrating the plain `streamOptions.requestContext`
 * object into a live `RequestContext` before the wake signal runs.
 */
function buildIfIdleOptions(ifIdle: ScheduleIfIdle): AgentSignalIfIdleOptions {
  const requestContext = ifIdle.streamOptions?.requestContext;
  return {
    ...(ifIdle.behavior ? { behavior: ifIdle.behavior } : {}),
    ...(ifIdle.attributes ? { attributes: ifIdle.attributes } : {}),
    ...(requestContext
      ? { streamOptions: { requestContext: new RequestContext(Object.entries(requestContext)) } }
      : {}),
    ...(ifIdle.requireClaimedOwner ? { requireClaimedOwner: true } : {}),
  };
}

function mergeEffective(base: ScheduleEffective, overrides: SchedulePrepareResult | undefined): ScheduleEffective {
  if (!overrides) return base;
  return {
    ...base,
    ...overrides,
  };
}

function mergeProviderOptions(
  fromHook: Record<string, unknown> | undefined,
  scheduleRunMeta: Record<string, unknown>,
): Record<string, any> {
  const base = (fromHook ?? {}) as Record<string, any>;
  const baseMastra = (base.mastra ?? {}) as Record<string, unknown>;
  return {
    ...base,
    mastra: {
      ...baseMastra,
      schedule: scheduleRunMeta,
    },
  };
}

async function loadScheduleRef(
  mastra: Mastra,
  scheduleId: string,
  target: Extract<ScheduleTarget, { type: 'agent' }>,
  logger?: LooseLogger,
): Promise<{ id: string; agentId: string; name?: string; [key: string]: unknown }> {
  try {
    const schedule = await mastra.schedules.get(scheduleId);
    if (schedule && schedule.agentId !== undefined) return { ...schedule, agentId: schedule.agentId };
  } catch (err) {
    // Fall back to a minimal projection from the event target, but surface
    // the failure so a persistently-broken schedules store isn't invisible.
    logger?.debug?.('AgentScheduleWorker: failed to load schedule row for hook context', { scheduleId, error: err });
  }
  return scheduleRefFromTarget(scheduleId, target);
}

/** Minimal hook-context projection built from the fire event's target. */
function scheduleRefFromTarget(
  scheduleId: string,
  target: Extract<ScheduleTarget, { type: 'agent' }>,
): { id: string; agentId: string; name?: string } {
  return {
    id: scheduleId,
    agentId: target.agentId,
    ...(target.name !== undefined ? { name: target.name } : {}),
  };
}

async function safeHookCall(logger: LooseLogger | undefined, fn: () => unknown): Promise<void> {
  try {
    await fn();
  } catch (err) {
    logger?.error?.('AgentScheduleWorker: hook threw, ignoring', { error: err });
  }
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  return name === 'AbortError';
}

function extractRunId(value: unknown): string | undefined {
  if (value && typeof value === 'object' && 'runId' in value) {
    const runId = (value as { runId?: unknown }).runId;
    if (typeof runId === 'string') return runId;
  }
  return undefined;
}

function extractRunSnapshot(
  value: unknown,
): { text?: string; usage?: Record<string, unknown>; finishReason?: string } | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const v = value as { text?: unknown; usage?: unknown; finishReason?: unknown };
  const snapshot: { text?: string; usage?: Record<string, unknown>; finishReason?: string } = {};
  if (typeof v.text === 'string') snapshot.text = v.text;
  if (v.usage && typeof v.usage === 'object') snapshot.usage = v.usage as Record<string, unknown>;
  if (typeof v.finishReason === 'string') snapshot.finishReason = v.finishReason;
  return Object.keys(snapshot).length > 0 ? snapshot : undefined;
}
