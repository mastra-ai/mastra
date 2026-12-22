import type { PubSub } from '../../events/pubsub';
import { AGENT_STREAM_TOPIC } from '../streams/constants';

/**
 * Where a tool step on the native evented engine leaves the prompts of its suspension, in its suspend payload. That
 * engine saves the suspension after the step returns, possibly in another process, so the step captures them instead
 * of publishing, and the worker that saves the suspension publishes them (COR-1627).
 */
export const PUBLISH_AFTER_SAVE_KEY = '__publishAfterSave';

export type CapturedPublish = { topic: string; event: Record<string, unknown> };

/**
 * The topic of a capture that is never published: the process that publishes the capture calls the run's `onSuspend`
 * run hooks with its event instead, so they too run once the suspension can be answered.
 */
export const ON_SUSPEND_HOOKS_TOPIC = '__onSuspendHooks';

export interface CapturedPublishes {
  /** Tells the copies of one capture apart from another capture: the engine keeps a suspend payload more than once. */
  id: string;
  /** The claim of the execution that captured them. A later execution does not publish them again. */
  executionId?: string;
  /** The agent whose run stream they go on. */
  agentId?: string;
  publishes: CapturedPublish[];
}

/** A pubsub that records what is published on it instead of publishing it. */
export function capturingPubSub(pubsub: PubSub, into: CapturedPublish[]): PubSub {
  return new Proxy(pubsub, {
    get(target, property) {
      if (property === 'publish') {
        return async (topic: string, event: Record<string, unknown>) => {
          // Copied as JSON: it travels in the suspend payload, which is saved and may cross processes.
          into.push({ topic, event: JSON.parse(JSON.stringify(event)) });
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export function capturedPublishes(
  publishes: CapturedPublish[],
  owner: { executionId?: string; agentId?: string },
): CapturedPublishes {
  return {
    id: crypto.randomUUID(),
    ...(owner.executionId !== undefined ? { executionId: owner.executionId } : {}),
    ...(owner.agentId !== undefined ? { agentId: owner.agentId } : {}),
    publishes,
  };
}

/**
 * The publishes the tool steps of a suspended run captured in `executionId`, in order, each capture once. The tool
 * steps of a resumed run that are still suspended keep the captures of the execution that suspended them, which
 * were published then.
 *
 * Captures are read only where the framework puts them: at the top of a suspend payload, and in the engine's copies
 * of each suspended iteration's payload under `__workflow_meta.foreachOutput`. Tool arguments and tool suspend data,
 * which a model or tool controls, sit deeper in the payload and are never read, and only publishes on the run's own
 * stream, and the run's `onSuspend` hooks, are kept.
 */
export function publishesToReplay(
  result: unknown,
  runId: string,
  executionId?: string,
): { publishes: CapturedPublish[]; agentId?: string } {
  const seen = new Set<string>();
  const publishes: CapturedPublish[] = [];
  const topic = AGENT_STREAM_TOPIC(runId);
  let agentId: string | undefined;
  const visitPayload = (payload: unknown) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    const record = payload as Record<string, unknown>;
    const capture = record[PUBLISH_AFTER_SAVE_KEY] as Partial<CapturedPublishes> | undefined;
    if (capture?.id && !seen.has(capture.id) && Array.isArray(capture.publishes)) {
      seen.add(capture.id);
      if (capture.executionId === executionId) {
        agentId ??= capture.agentId;
        publishes.push(
          ...capture.publishes.filter(
            publish =>
              publish?.topic === topic || (publish?.topic === ON_SUSPEND_HOOKS_TOPIC && publish.event?.runId === runId),
          ),
        );
      }
    }
    const iterations = (record.__workflow_meta as { foreachOutput?: unknown } | undefined)?.foreachOutput;
    if (Array.isArray(iterations)) {
      for (const iteration of iterations) visitPayload((iteration as { suspendPayload?: unknown })?.suspendPayload);
    }
  };
  visitPayload((result as { suspendPayload?: unknown } | undefined)?.suspendPayload);
  return { publishes, agentId };
}
