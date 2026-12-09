import type { Mastra } from '@mastra/core';
import { isDurableAgentLike, type AgentExecutionOptionsBase } from '@mastra/core/agent';
import type { DurableAgentStreamResult } from '@mastra/core/agent/durable';
import { ProcessorRunner, ProcessorState } from '@mastra/core/processors';
import type { ChunkType, MastraModelOutput } from '@mastra/core/stream';
import { z } from 'zod';

const toolCallsSchema = z.array(
  z.object({ toolCallId: z.string(), toolName: z.string(), providerExecuted: z.boolean().optional() }),
);
const toolResultsSchema = z.array(
  toolCallsSchema.element.extend({
    result: z.unknown().optional(),
    error: z.unknown().optional(),
    aborted: z.boolean().optional(),
    resultBlocked: z.boolean().optional(),
    approval: z.object({ approved: z.boolean().optional() }).optional(),
  }),
);

function isCompletedTool(outcome: z.infer<typeof toolResultsSchema>[number]) {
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

function isTerminalToolPart<Output>(part: ChunkType<Output>): part is ToolOutcomePart<Output> {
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
  if (!firstProcessor || !(states instanceof Map)) return undefined;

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
    read: (output: MastraModelOutput<unknown>) => readProcessorOutcomes(output, install.observed),
    cleanup,
  };
}

type FinishPayload = Extract<ChunkType, { type: 'finish' }>['payload'];

const durableToolStepSchema = z.object({
  toolCalls: toolCallsSchema,
  toolResults: toolResultsSchema,
});

function durableStepHasPendingTools(finish: FinishPayload | undefined) {
  const step = durableToolStepSchema.safeParse(finish?.output?.steps?.at(-1));
  if (!step.success) return undefined;
  return step.data.toolCalls.some(
    call =>
      !call.providerExecuted &&
      !step.data.toolResults.some(
        outcome =>
          outcome.toolCallId === call.toolCallId && outcome.toolName === call.toolName && isCompletedTool(outcome),
      ),
  );
}

type RoutedAgent = Awaited<ReturnType<Mastra['getAgentById']>>;
type StreamOptions = AgentExecutionOptionsBase<unknown> & { structuredOutput?: never };

/** Reads a complete routed response while keeping SDK stream and processor details at this boundary. */
export async function streamRoutedAgent(agent: RoutedAgent, message: string, options: StreamOptions) {
  const observation = isDurableAgentLike(agent) ? undefined : observeRoutedTools(options.abortSignal);
  try {
    const openStream: (
      message: string,
      options: StreamOptions,
    ) => Promise<MastraModelOutput<unknown> | DurableAgentStreamResult<unknown>> = agent.stream;
    const stream = await openStream.call(agent, message, {
      ...options,
      closeOnSuspend: true,
      eagerToolExecution: false,
    });
    const wrapped = 'output' in stream;
    const output = wrapped ? stream.output : stream;
    const settledTools = new Map<string, string>();
    let finish: FinishPayload | undefined;
    let suspended = false;
    try {
      for await (const chunk of output.fullStream) {
        if (chunk.runId !== stream.runId) continue;
        if (chunk.type === 'step-start') settledTools.clear();
        if (chunk.type === 'finish') finish = chunk.payload;
        if (isTerminalToolPart(chunk)) {
          settledTools.set(chunk.payload.toolCallId, chunk.payload.toolName);
        }
      }
      const result = await output.getFullOutput();
      suspended = result.finishReason === 'suspended';
      if (result.error) throw result.error;
      const finalStep = result.steps.at(-1);
      for (const { payload } of finalStep?.toolResults ?? result.toolResults) {
        settledTools.set(payload.toolCallId, payload.toolName);
      }
      // The step's model content also includes results that output processors omitted from the stream.
      for (const part of finalStep?.content ?? []) {
        if (part.type === 'tool-result') settledTools.set(part.toolCallId, part.toolName);
      }
      // Use the calls the SDK actually dispatched, including any edits by processors.
      const nativeOutput = finish?.output;
      const nativeCalls = toolCallsSchema.safeParse(
        nativeOutput && 'toolCalls' in nativeOutput ? nativeOutput.toolCalls : undefined,
      );
      const finalCalls = nativeCalls.success
        ? nativeCalls.data
        : (finalStep?.toolCalls ?? result.toolCalls).map(({ payload }) => payload);
      const observed = observation?.read(output);
      const outcomes = observed ?? settledTools;
      // A filtered stream can omit the final step boundary. Require native evidence
      // when the installed SDK does not expose the pre-filter state we expect.
      const cannotVerifyTools = !observed && Boolean(output.processorRunner?.outputProcessors.length);
      const pendingTool =
        (wrapped ? durableStepHasPendingTools(finish) : undefined) ??
        (cannotVerifyTools
          ? undefined
          : finalCalls.some(call => !call.providerExecuted && outcomes.get(call.toolCallId) !== call.toolName));
      const unverifiedTools = pendingTool === undefined && finalCalls.some(call => !call.providerExecuted);
      const toolTurn = result.finishReason === 'tool-calls';
      const stopCause = finish?.stopCause;
      // Mastra can end a completed tool turn with `other` after a reactive update.
      const completed =
        result.finishReason === 'stop' ||
        (toolTurn && stopCause !== 'max_steps' && stopCause !== undefined) ||
        (result.finishReason === 'other' && stopCause === 'stop_condition' && finalCalls.length > 0);
      if (
        result.tripwire ||
        !completed ||
        pendingTool ||
        (unverifiedTools && (toolTurn || stopCause === 'stop_condition')) ||
        typeof result.text !== 'string' ||
        !result.text.trim()
      ) {
        throw new Error('The selected agent did not produce a completed response.');
      }
      return result.text;
    } finally {
      if (wrapped && !suspended) stream.cleanup();
    }
  } finally {
    observation?.cleanup();
  }
}
