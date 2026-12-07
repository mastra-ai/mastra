import { ProcessorRunner, ProcessorState } from '@mastra/core/processors';
import type { ChunkType, MastraModelOutput } from '@mastra/core/stream';
import { z } from 'zod';

export const toolCallsSchema = z.array(
  z.object({ toolCallId: z.string(), toolName: z.string(), providerExecuted: z.boolean().optional() }),
);
export const toolResultsSchema = z.array(
  toolCallsSchema.element.extend({
    result: z.unknown().optional(),
    error: z.unknown().optional(),
    aborted: z.boolean().optional(),
    resultBlocked: z.boolean().optional(),
    approval: z.object({ approved: z.boolean().optional() }).optional(),
  }),
);

export function isCompletedTool(outcome: z.infer<typeof toolResultsSchema>[number]) {
  return (
    outcome.providerExecuted ||
    outcome.result !== undefined ||
    outcome.error !== undefined ||
    outcome.aborted ||
    outcome.resultBlocked ||
    outcome.approval?.approved === false
  );
}

type ToolOutcomePart<Output> = Extract<
  ChunkType<Output>,
  { type: 'tool-result' | 'tool-error' | 'tool-output-denied' }
>;

export function isTerminalToolPart<Output>(part: ChunkType<Output>): part is ToolOutcomePart<Output> {
  return (
    (part.type === 'tool-result' && !part.payload.preliminary) ||
    part.type === 'tool-error' ||
    part.type === 'tool-output-denied'
  );
}

type ToolOutcomes = Map<string, string>;
type RunOutcomes = Map<string, ToolOutcomes>;
type ProcessorStates = Map<string, ProcessorState<unknown>>;

function capturePart<Output>(observed: WeakMap<object, RunOutcomes>, owner: object, part: ChunkType<Output>) {
  if (part.type === 'step-start') {
    const runs = observed.get(owner) ?? new Map<string, ToolOutcomes>();
    runs.set(part.runId, new Map());
    observed.set(owner, runs);
  } else if (isTerminalToolPart(part)) {
    observed.get(owner)?.get(part.runId)?.set(part.payload.toolCallId, part.payload.toolName);
  }
}

function replaceMethod<Target extends object, Key extends keyof Target>(
  target: Target,
  key: Key,
  wrap: (original: Target[Key]) => Target[Key],
) {
  const original = Object.getOwnPropertyDescriptor(target, key);
  if (!original || !('value' in original)) return undefined;
  const wrapped = wrap(target[key]);
  if (!Reflect.defineProperty(target, key, { ...original, value: wrapped })) return undefined;
  return () => {
    if (target[key] === wrapped) Reflect.defineProperty(target, key, original);
  };
}

function readProcessorOutcomes(output: MastraModelOutput<unknown>, observed: WeakMap<object, RunOutcomes>) {
  const runner = output.processorRunner;
  const firstProcessor = runner?.outputProcessors[0];
  // Model steps and tool execution share the state map of the returned plain stream.
  const states = (runner as unknown as { processorStates?: ProcessorStates } | undefined)?.processorStates;
  if (!firstProcessor || !states) return undefined;

  const capturedOnRunner = observed.get(states)?.get(output.runId);
  if (capturedOnRunner) return capturedOnRunner;
  const firstState = states.get(firstProcessor.id);
  if (!firstState) return undefined;
  return observed.get(firstState)?.get(output.runId);
}

let active: ReturnType<typeof installObservation> | undefined;

function installObservation() {
  // Weak keys belong to individual native streams. An agent that is still
  // opening never owns or retains the results of sibling streams.
  const observed = new WeakMap<object, RunOutcomes>();
  const restore =
    replaceMethod(ProcessorState.prototype, 'addInputPart', add => {
      return function (this: ProcessorState, part) {
        capturePart(observed, this, part);
        return add.call(this, part);
      };
    }) ??
    replaceMethod(ProcessorRunner.prototype, 'processPart', process => {
      return function <Output>(this: ProcessorRunner, ...args: Parameters<typeof process<Output>>) {
        const [part, states] = args;
        if ((args[8] ?? 0) === 0) capturePart(observed, states, part);
        return (process<Output>).apply(this, args);
      };
    });
  return { users: 0, observed, restore };
}

/**
 * Tracks terminal native tool outcomes per stream. Release the observer after generation or on
 * cancellation.
 */
export function observeRoutedTools(abortSignal?: AbortSignal) {
  active ??= installObservation();
  const install = active;
  install.users++;
  let released = false;
  const cleanup = () => {
    if (released) return;
    released = true;
    abortSignal?.removeEventListener('abort', cleanup);
    if (--install.users === 0) {
      install.restore?.();
      active = undefined;
    }
  };
  if (abortSignal?.aborted) cleanup();
  else abortSignal?.addEventListener('abort', cleanup, { once: true });
  return {
    available: Boolean(install.restore),
    read: (output: MastraModelOutput<unknown>) => readProcessorOutcomes(output, install.observed),
    cleanup,
  };
}
