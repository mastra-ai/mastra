import type { RunRegistryEntry } from './types';

/**
 * How a `RunRegistryEntry` field reaches a process other than the one that started the run.
 * The registry is a per-process cache; any process sharing storage and pubsub can run a step.
 *
 * - `S` saved: JSON written with the step output or workflow snapshot.
 * - `R` rebuilt: recreated on the running process from a named source.
 * - `L` live handle: one owner process; others reach it over pubsub keyed by run id.
 * - `P` pinned: only valid on the starting process; other processes fail loudly.
 * - `X` not carried: process-local by design (caches, per-step buffers, live spans, credentials).
 *
 * See mastra-ai/alexandria `knowledge/features/agents/features/durable-agents/specs/cross-process-run-state/v1/03-contract.md`.
 */
export type RunStateMode = 'S' | 'R' | 'L' | 'P' | 'X';

export interface RunStateFieldMode {
  /** The mode the field has, or should have when `status` is set. */
  mode: RunStateMode;
  /** Where an `R` field is rebuilt from, or where an `S` field is saved. */
  source?: string;
  /**
   * `dropped`: lost today when another process runs the step, pinned by a split scenario.
   * `suspected`: code reading says lost; not yet reproduced under split mode.
   */
  status?: 'dropped' | 'suspected';
  /** Ticket tracking the loss. */
  ticket?: string;
  note?: string;
}

const SPAN = 'Live span; ended on the process that opened it.';
const DEADLINE_BUFFER =
  'Deadline-save buffer written and read by the process running the step; only kept when timeoutTotalMs is set there.';
const STEP_LOCAL = 'Held for one LLM step by the process running it.';
const CALL_TIME_FN = 'Closure from the call options; would be rebuilt by name (W4).';

export const RUN_STATE_MODES = {
  openStepSpan: { mode: 'X', note: SPAN },
  tracingTermination: { mode: 'S', source: 'iteration state' },
  tracingDelegationFailure: { mode: 'S', source: 'iteration state' },
  tracingStopCause: { mode: 'S', source: 'iteration state' },
  agentId: { mode: 'S', source: 'workflow input agentId' },
  isPlaceholder: { mode: 'X', note: 'Process-local marker that the entry must be rebuilt.' },
  autoResumeSuspendedTools: { mode: 'S', source: 'persisted with each suspension (#30190)' },
  tools: {
    mode: 'R',
    source: 'rebuildRunToolsFromMastra -> agent.getToolsForExecution',
    status: 'dropped',
    ticket: 'COR-1688',
    note: 'Per-step tools added by input processors are not rebuilt. Each tool call carries the step tool manifest (offeredTools), so another process names the processor instead of reporting the tool not found, and runs nothing the model was not offered.',
  },
  baseTools: { mode: 'R', source: 'agent.getToolsForExecution' },
  requestTools: { mode: 'R', source: 'agent.getToolsForExecution with the resuming request context' },
  toolsSegment: { mode: 'S', source: 'step segment in the request context' },
  toolsStepToken: {
    mode: 'X',
    note: "Marks which model step wrote this process's tool snapshot; another process has none, by design.",
  },
  methodType: {
    mode: 'S',
    status: 'dropped',
    ticket: 'COR-1694',
    note: 'Cold tool rebuild does not pass methodType, so sub-agent tools may be built for the default method.',
  },
  saveQueueManager: { mode: 'R', source: 'makeSaveQueueManager(memory)' },
  memory: { mode: 'R', source: 'agent.getMemory' },
  memoryAuthorizationChecks: { mode: 'X', note: 'Per-process cache of granted checks; re-checked elsewhere.' },
  model: { mode: 'R', source: 'agent.getModel or resolveModel(modelConfig)' },
  modelList: { mode: 'R', source: 'agent.getModelList' },
  workspace: { mode: 'R', source: 'agent.getWorkspace' },
  requestContext: {
    mode: 'S',
    source: 'requestContextEntries in the workflow input',
    status: 'dropped',
    ticket: 'COR-1521',
    note: 'Non-JSON values are dropped.',
  },
  requestContextRebuilt: { mode: 'X', note: 'Process-local flag.' },
  requestContextSegment: { mode: 'S', source: 'step segment in the request context' },
  mcp: {
    mode: 'L',
    status: 'dropped',
    ticket: 'COR-1694',
    note: 'MCP server context and notifiers from the call options never reach tools on another process.',
  },
  cleanup: { mode: 'X', note: 'Releases this process’s resources.' },
  runScope: { mode: 'X', note: 'Per-process cache; values stored in it need their own mode (reply streams: W5).' },
  messageList: { mode: 'S', source: 'messageListState in the step output' },
  completedStepsState: { mode: 'X', note: DEADLINE_BUFFER },
  streamedStepText: { mode: 'X', note: DEADLINE_BUFFER },
  settledToolResults: { mode: 'X', note: DEADLINE_BUFFER },
  inputProcessors: { mode: 'R', source: 'rebuildProcessorPipeline' },
  llmRequestInputProcessors: {
    mode: 'R',
    source: 'rebuildProcessorPipeline',
    status: 'dropped',
    ticket: 'COR-1694',
    note: 'Includes the request hooks of error processors; those passed to stream() are replaced by the agent defaults.',
  },
  outputProcessors: {
    mode: 'R',
    source: 'rebuildProcessorPipeline',
    status: 'dropped',
    ticket: 'COR-1694',
    note: 'Agent-level processors are rebuilt; output processors passed to stream() are not.',
  },
  errorProcessors: {
    mode: 'R',
    source: 'rebuildProcessorPipeline',
    status: 'dropped',
    ticket: 'COR-1694',
    note: 'Rebuilt from the agent; error processors passed to stream() are replaced by the agent defaults.',
  },
  processorStates: {
    mode: 'S',
    status: 'dropped',
    ticket: 'COR-1401',
    note: 'Rebuilt as an empty map.',
  },
  agent: { mode: 'R', source: 'mastra.getAgentById' },
  backgroundTaskManager: { mode: 'R', source: 'resolveBackgroundTasks' },
  backgroundTasksConfig: { mode: 'R', source: 'agent.getBackgroundTasksConfig' },
  agentSpan: { mode: 'X', note: SPAN },
  modelSpan: { mode: 'X', note: SPAN },
  resumeAgentSpan: { mode: 'X', note: SPAN },
  resumeModelSpan: { mode: 'X', note: SPAN },
  resumeCompletionStartTime: { mode: 'X', note: SPAN },
  resumeTimeToFirstTokenMs: { mode: 'X', note: SPAN },
  stopWhen: { mode: 'R', source: 'named function (W4)', status: 'dropped', ticket: 'COR-1564', note: CALL_TIME_FN },
  onIterationComplete: {
    mode: 'R',
    source: 'named function (W4)',
    status: 'dropped',
    ticket: 'COR-1694',
    note: CALL_TIME_FN,
  },
  toolPayloadTransform: {
    mode: 'R',
    source: 'named function (W4)',
    status: 'dropped',
    ticket: 'COR-1694',
    note: 'Only the JSON targets are serialized.',
  },
  prepareStep: { mode: 'R', source: 'named function (W4)', status: 'dropped', ticket: 'COR-1694', note: CALL_TIME_FN },
  isTaskComplete: { mode: 'R', source: 'restoreCompletionPolicy (#29037)' },
  goal: { mode: 'R', source: 'agent goal config' },
  requireToolApproval: {
    mode: 'R',
    source: 'named function (W4)',
    status: 'dropped',
    ticket: 'COR-1694',
    note: 'A function policy becomes the boolean shadow `true`.',
  },
  delegation: { mode: 'R', source: 'named function (W4)', status: 'dropped', ticket: 'COR-1694', note: CALL_TIME_FN },
  drainPendingSignals: {
    mode: 'L',
    note: 'Fallback only: thread runs drain from storage (stored signal drain), which split thread-signal scenarios cover.',
  },
  enqueuePendingSignal: { mode: 'L', note: 'Starter’s thread stream runtime.' },
  pendingProcessorSignals: {
    mode: 'S',
    status: 'dropped',
    ticket: 'COR-1694',
    note: 'Reminders for thread-less runs sit on the entry of the process that sent them; another process never sees them.',
  },
  subscribePendingSignals: { mode: 'L', note: 'Starter’s thread stream runtime.' },
  stopStepSignalListener: { mode: 'X', note: STEP_LOCAL },
  interruptStepForSignals: { mode: 'X', note: STEP_LOCAL },
  onSignalAvailable: { mode: 'X', note: STEP_LOCAL },
  pendingSignalsStore: { mode: 'R', source: 'durableRunSignalsStore' },
  generateThreadTitle: { mode: 'R', source: 'generateDurableThreadTitle via mastra.getAgentById (#30520)' },
  streamThreadTitle: {
    mode: 'S',
    status: 'dropped',
    ticket: 'COR-1694',
    note: 'The finish step on another process skips the data-thread-title chunk.',
  },
  onTitleGenerated: {
    mode: 'R',
    source: 'named function (W4)',
    status: 'dropped',
    ticket: 'COR-1694',
    note: CALL_TIME_FN,
  },
  initialSignalEchoes: {
    mode: 'R',
    source: 'getInitialSignalEchoes(messageList)',
    status: 'dropped',
    ticket: 'COR-1694',
    note: 'Set during preparation; a first LLM step on another process echoes nothing.',
  },
  abortSignal: { mode: 'L', source: 'abort-transport' },
  abortController: { mode: 'L', source: 'abort-transport' },
  timeoutTotalMs: {
    mode: 'R',
    source: 'modelSettings.timeout.totalMs in the workflow input',
    status: 'dropped',
    ticket: 'COR-1694',
    note: 'Set only by preparation; on another process a total timeout does not end a run held by a hanging tool.',
  },
  deadlineErrorRedelivered: { mode: 'X', note: 'Per-process, per-segment flag.' },
  deadlineClosesStoredSignals: { mode: 'X', note: 'Per-process flag.' },
  remoteAbortListener: { mode: 'X', note: 'This process’s abort subscription.' },
  workflowExecution: { mode: 'X', note: 'Promise of the execution this process drives.' },
  executionFence: { mode: 'X', note: 'Lease of the call driving the run in this process.' },
  eventedExecution: { mode: 'X', note: 'Starter-side flag.' },
  resumeToolCallId: { mode: 'X', note: 'Set by the resume driving the run in this process.' },
  pendingSuspensionEvents: { mode: 'X', note: 'Per-step queue flushed after the snapshot is saved.' },
  mastra: { mode: 'X', note: 'Each process’s own instance.' },
  tripwire: { mode: 'S', source: 'inputTripwire in the step input' },
  callTimeHeaders: { mode: 'X', note: 'Credentials stay out of storage by design.' },
  structuredOutput: {
    mode: 'S',
    source: 'JSON Schema in the workflow input',
    status: 'dropped',
    ticket: 'COR-1308',
    note: 'The finish step on another process falls back to JSON Schema; refinements and transforms are lost.',
  },
  returnScorerData: { mode: 'S', source: 'SerializableDurableOptions' },
} as const satisfies Record<keyof RunRegistryEntry, RunStateFieldMode>;
