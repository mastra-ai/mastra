import type { Trajectory, TrajectoryStep } from '@mastra/core/evals';
import { collectToolMocks } from '@mastra/core/utils/collect-tool-mocks';
import { safeStringify } from '@mastra/core/utils/safe-stringify';
import type { AddDatasetItemDialogProps, AddDatasetItemInitialValues, TrajectoryExpectation } from '@/domains/datasets';
import type { SpanRecord } from '@/domains/traces/types';
import { getSpanSignal } from '@/domains/traces/utils/span-signal';

type ExpectedStep = NonNullable<TrajectoryExpectation['steps']>[number];

export type TraceAsDatasetItemArgs = {
  traceId?: string;
  /** The trace's root span: its input and output prefill the item (see `useTraceAsItemData` in `@mastra/react/hooks/traces`). */
  rootSpan?: SpanRecord;
  /** The trace's trajectory: its steps prefill the expected trajectory and tool mocks. */
  trajectory?: Pick<Trajectory, 'steps'>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const readsAsJson = (text: string) => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/** Strings show as plain text, unless the text reads as JSON: those stay quoted so they are saved back as strings. */
function toEditorText(value: unknown): string {
  if (typeof value === 'string' && !readsAsJson(value)) return value;
  return safeStringify(value, 2);
}

function getInitialInput(traceDetails?: SpanRecord): string {
  if (traceDetails?.input == null) return '{}';

  // A chat message is recorded as a signal: keep what the user sent, as a valid MessageListInput
  const signal = getSpanSignal(traceDetails);
  if (signal?.type === 'user') {
    const { contents } = signal;
    return toEditorText(typeof contents === 'string' ? contents : { role: 'user', content: contents });
  }

  // Unwrap legacy { messages } wrapper from agent_run spans so the dataset item stores a valid MessageListInput
  const spanInput = traceDetails.input;
  const isWrappedAgentInput = traceDetails.spanType === 'agent_run' && isRecord(spanInput) && 'messages' in spanInput;
  const rawInput = isWrappedAgentInput ? (spanInput.messages ?? traceDetails.input) : traceDetails.input;

  return toEditorText(rawInput);
}

/** A recorded step as an expectation: what it did, without how long it took or what ran inside it. */
function toExpectedStep(step: TrajectoryStep): ExpectedStep {
  // Expectations can't type provider-executed tools yet, so those match by name only.
  if (step.stepType === 'provider_tool_call') return { name: step.name };
  const { children: _children, durationMs: _durationMs, metadata: _metadata, ...expected } = step;
  return expected;
}

/**
 * What a dataset item saved from a trace starts from: the root span's input and output, the trajectory's steps
 * and the tool mocks they recorded, and the trace as its source. The host loads the trace (`useTraceAsItemData`
 * from `@mastra/react/hooks/traces`) and spreads these into its `AddDatasetItemDialog`.
 */
export function traceAsDatasetItemValues({
  traceId,
  rootSpan,
  trajectory,
}: TraceAsDatasetItemArgs): Pick<AddDatasetItemDialogProps, 'initialValues' | 'source'> {
  const steps = trajectory?.steps ?? [];
  // Derive item-level tool mocks from the recorded tool calls in the trajectory
  const toolMocks = collectToolMocks(steps);
  const initialValues: AddDatasetItemInitialValues = {
    initialInput: getInitialInput(rootSpan),
    initialGroundTruth: rootSpan?.output != null ? toEditorText(rootSpan.output) : '',
    initialToolMocks: toolMocks.length > 0 ? safeStringify(toolMocks, 2) : undefined,
    initialTrajectory: steps.length > 0 ? { steps: steps.map(toExpectedStep), ordering: 'relaxed' } : undefined,
  };
  return { initialValues, source: traceId ? { type: 'trace', referenceId: traceId } : undefined };
}
