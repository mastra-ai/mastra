/**
 * Topics and event types of an agent's resumable run stream.
 */

/**
 * Generate the pubsub topic name for agent streaming events
 * @param runId - The unique run identifier
 * @returns The topic name for subscribing/publishing agent stream events
 */
export const AGENT_STREAM_TOPIC = (runId: string): string => `agent.stream.${runId}`;

/**
 * Generate the pubsub topic name for agent control messages.
 *
 * Separate from {@link AGENT_STREAM_TOPIC} because control messages travel the
 * opposite direction: stream events flow worker -> consumer, control messages
 * flow caller -> worker. Keeping them apart means stream consumers never see
 * control traffic and vice versa.
 *
 * @param runId - The unique run identifier
 * @returns The topic name for publishing/subscribing agent control events
 */
export const AGENT_CONTROL_TOPIC = (runId: string): string => `agent.control.${runId}`;

/**
 * Event type constants for agent control events
 */
export const AgentControlEventTypes = {
  /**
   * Request that a run abort itself. Published by `abort()` in whichever
   * process the caller lives in; handled by whichever process is actually
   * executing the run's steps.
   */
  ABORT_REQUEST: 'abort-request',
  /**
   * A signal for the run was stored. Published by the sender once the insert
   * committed, carrying only the signal's id; handled by whichever process is
   * executing the run's model request, which may stop it to ask again with the
   * signal. Only a hint: the stored row reaches the run at its next drain
   * either way.
   * @internal Only Mastra publishes and handles it.
   */
  SIGNAL_AVAILABLE: 'signal-available',
} as const;

/**
 * Event type constants for agent stream events
 */
export const AgentStreamEventTypes = {
  /** Chunk of streaming data (text, tool call, etc.) */
  CHUNK: 'chunk',
  /** Internal boundary preceding all output from an LLM execution step. */
  ITERATION_START: 'iteration-start',
  /** Start of a new step in the agentic loop */
  STEP_START: 'step-start',
  /** End of a step in the agentic loop */
  STEP_FINISH: 'step-finish',
  /** Agent execution completed successfully */
  FINISH: 'finish',
  /** Error occurred during execution */
  ERROR: 'error',
  /** Workflow suspended (e.g., for tool approval) */
  SUSPENDED: 'suspended',
  /** Execution aborted by abortSignal */
  ABORT: 'abort',
  /** Single agentic-loop iteration completed (observability hook) */
  ITERATION_COMPLETE: 'iteration-complete',
  /**
   * A new execution claimed the run. Carries no chunk: consumers only raise
   * their generation so events the superseded execution still publishes are
   * dropped.
   */
  OWNERSHIP_CLAIMED: 'ownership-claimed',
  /**
   * The run's suspension is saved and can be resumed. Carries no chunk: readers release the
   * events marked `awaitsPersist` they held back until now.
   * @internal Only Mastra publishes and handles it.
   */
  SUSPENSION_PERSISTED: 'suspension-persisted',
} as const;

/** How long a finished run's stream stays replayable before it is cleaned up. */
export const DEFAULT_STREAM_CLEANUP_TIMEOUT_MS = 30_000;
