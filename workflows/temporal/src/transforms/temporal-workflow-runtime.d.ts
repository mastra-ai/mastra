import type {
  ResumeTracingContext,
  SpanSnapshot,
  SpanType,
  TracingOptions,
  TracingPolicy,
} from '@mastra/core/observability';
import type { ActivityOptions } from '@temporalio/workflow';

export type WorkflowRuntimeOptions = {
  startToCloseTimeout?: string;
  retry?: ActivityOptions['retry'];
};

export type StepExecutionResult = {
  status: 'success';
  payload: unknown;
  output: unknown;
  startedAt: number;
  endedAt: number;
  suspendPayload?: unknown;
  resumeData?: unknown;
};

/** A `.sleep()` / `.sleepUntil()` step whose Timer is still running. */
export type StepWaitingResult = {
  status: 'waiting';
  payload: unknown;
  startedAt: number;
};

/** What a run, a child run or a step needs to put its span in the run's trace. */
export interface TracingParams {
  /** The span to go under. A run the client starts has none. */
  parent?: ResumeTracingContext;
  /** That span without its input, output and attributes, so the Worker can rebuild it as the parent. */
  parentSnapshot?: Omit<SpanSnapshot<SpanType>, 'input' | 'output' | 'attributes'>;
  tracingPolicy?: TracingPolicy;
  /** The span to start when it is not a step span: a parallel, a branch, a loop, a sleep or a condition. */
  span?: { type: SpanType; name: string; attributes?: Record<string, unknown> };
  /** The policy of each workflow in the run that has one, by workflow id. A nested workflow uses its own. */
  tracingPolicies?: Record<string, TracingPolicy>;
}

export interface WorkflowExecutionResult {
  status: 'success' | 'running' | 'suspended';
  input: unknown;
  result?: unknown;
  state: unknown;
  steps: Record<string, StepExecutionResult | StepWaitingResult | unknown>;
  suspended?: string[][];
  suspendPayload?: Record<string, unknown>;
  traceId?: string;
  spanId?: string;
}

/** The first detail of a failed step's ApplicationFailure, set by MastraPlugin's Activities. */
export interface StepFailureDetails {
  /** The step's error as serialized by Mastra, with its own fields. */
  error: { name?: string; message: string } & Record<string, unknown>;
  tripwire?: { reason: string; retry?: boolean; metadata?: Record<string, unknown>; processorId?: string };
}

export type StepFailureResult = StepFailureDetails & {
  status: 'failed';
  payload: unknown;
  startedAt: number;
  endedAt: number;
};

/** The first detail of the ApplicationFailure a failed run ends with. */
export interface WorkflowFailureDetails extends StepFailureDetails {
  /** Records of the steps that ran, the failed ones included. */
  steps: Record<string, StepExecutionResult | StepFailureResult | unknown>;
  traceId?: string;
  spanId?: string;
}

/** Options of `.sleep()` / `.sleepUntil()`; a nonempty `id` replaces the generated step id. */
export type TimerOptions = { id?: string };

export type StepEntry = {
  type: 'step';
  step: { id: string };
};

export type ChildWorkflowEntry = {
  type: 'childWorkflow';
  workflowType: string;
  /** The nested workflow's Mastra id, which its step record uses. */
  id?: string;
};

export type ParallelEntry = StepEntry | ChildWorkflowEntry;

export type WorkflowRuntime = ((startArgs?: {
  runId?: string;
  resourceId?: string;
  requestContext?: unknown;
  validateInputs?: boolean;
  tracing?: TracingParams;
  tracingOptions?: TracingOptions;
  inputData?: unknown;
  initialState?: unknown;
}) => Promise<WorkflowExecutionResult>) & {
  then(stepId: string): WorkflowRuntime;
  thenWorkflow(workflowType: string, id: string): WorkflowRuntime;
  map(mappingId: string, options?: unknown): WorkflowRuntime;
  sleep(durationOrFnId: number | string, options?: TimerOptions): WorkflowRuntime;
  sleepUntil(dateOrFnId: Date | number | string | { fn: string }, options?: TimerOptions): WorkflowRuntime;
  parallel(entries: ParallelEntry[]): WorkflowRuntime;
  branch(pairs: [string, string | ChildWorkflowEntry][]): WorkflowRuntime;
  dowhile(target: string | ChildWorkflowEntry, condId: string): WorkflowRuntime;
  dountil(target: string | ChildWorkflowEntry, condId: string): WorkflowRuntime;
  foreach(
    target: string | ChildWorkflowEntry,
    opts?: { concurrency?: number | ((ctx: { inputData: unknown; getInitData: () => unknown }) => number) },
  ): WorkflowRuntime;
  commit(): WorkflowRuntime;
};

export class TemporalExecutionEngine {
  constructor(params?: { options?: WorkflowRuntimeOptions });
  execute(params: {
    workflowId: string;
    runId?: string;
    resourceId?: string;
    requestContext?: unknown;
    validateInputs?: boolean;
    tracing?: TracingParams;
    tracingOptions?: TracingOptions;
    graph: { id: string; steps: unknown[] };
    input?: unknown;
    initialState?: unknown;
  }): Promise<WorkflowExecutionResult>;
}

export function createWorkflow(workflowId: string, options?: WorkflowRuntimeOptions): WorkflowRuntime;
