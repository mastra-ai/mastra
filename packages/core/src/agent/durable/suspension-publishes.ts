import type { PubSub } from '../../events/pubsub';

/**
 * Where a tool step on the native evented engine leaves the prompts of its suspension, in its suspend payload. That
 * engine saves the suspension after the step returns, possibly in another process, so the step captures them instead
 * of publishing, and the worker that saves the suspension publishes them (COR-1627).
 */
export const PUBLISH_AFTER_SAVE_KEY = '__publishAfterSave';

export type CapturedPublish = { topic: string; event: Record<string, unknown> };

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
 */
export function publishesToReplay(
  result: unknown,
  executionId?: string,
): { publishes: CapturedPublish[]; agentId?: string } {
  const seen = new Set<string>();
  const publishes: CapturedPublish[] = [];
  let agentId: string | undefined;
  const visit = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) return value.forEach(visit);
    for (const [key, child] of Object.entries(value)) {
      if (key === PUBLISH_AFTER_SAVE_KEY) {
        const capture = child as Partial<CapturedPublishes> | undefined;
        if (!capture?.id || seen.has(capture.id) || !Array.isArray(capture.publishes)) continue;
        seen.add(capture.id);
        if (executionId !== undefined && capture.executionId !== undefined && capture.executionId !== executionId) {
          continue;
        }
        agentId ??= capture.agentId;
        publishes.push(...capture.publishes);
      } else {
        visit(child);
      }
    }
  };
  visit((result as { suspendPayload?: unknown } | undefined)?.suspendPayload);
  return { publishes, agentId };
}
