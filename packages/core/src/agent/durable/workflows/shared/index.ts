/**
 * Shared utilities for durable agentic workflows
 *
 * This module contains code shared between:
 * - Core DurableAgent workflow
 * - Inngest durable agent workflow
 * - Evented durable agent workflow
 */

export { executeDurableAgentScorers } from './execute-scorers';
export type { ExecuteDurableAgentScorersParams } from './execute-scorers';

export {
  modelConfigSchema,
  modelListEntrySchema,
  accumulatedUsageSchema,
  durableAgenticOutputSchema,
  baseDurableAgenticInputSchema,
  baseIterationStateSchema,
  durableOptionsSchema,
} from './schemas';
export type { BaseIterationState, AccumulatedUsage } from './schemas';

export {
  calculateAccumulatedUsage,
  buildStepRecord,
  carriedSpanClocks,
  createBaseIterationStateUpdate,
} from './iteration-state';
export type { IterationStateUpdateInput, StepRecord } from './iteration-state';

export { loadAccumulatedSteps, readAccumulatedSteps, storeAccumulatedSteps } from './accumulated-steps';

export { loadRunConstants } from './run-constants';

export {
  buildDeferredStepFinishChunk,
  buildDurableStepContent,
  durableStopConditionSteps,
  expandDurableSteps,
} from '@internal/core/durable';

export {
  dehydrateMessageListState,
  dehydrateSnapshotTranscripts,
  hydrateMessageListState,
  loadRunStoredMessages,
  openMessageListState,
  readMessageListState,
  releaseMessageListState,
  storeMessageListState,
} from './message-list-state';

export { resolveDurableToolCallConcurrency, toolCallsRunSideBySide } from './tool-call-concurrency';
