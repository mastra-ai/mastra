import { workItemSource } from '@internal/factory-contract';

import { boardFlow, hasPullRequest, reviewedChangeRequest, REVIEW_CONTEXT } from '../boards/index.js';
import type { BoardDefinition, BoardPhaseOutcome } from '../boards/index.js';
import {
  countOutcome,
  OUTCOME_COUNTS_METADATA_KEY,
  OUTCOME_RECORDS_METADATA_KEY,
  PHASE_OUTCOME_METADATA_KEY,
  reportedPhaseOutcome,
  sendsBack,
  storedOutcomeCounts,
  storedOutcomeRecords,
} from '../boards/phase-outcomes.js';
import type { OutcomeRecord, ReportedPhaseOutcome } from '../boards/phase-outcomes.js';
import { legacyOutcomeCounts } from '../boards/work-migrations.js';
import type { Card, FactoryRunBindingRecord, WorkItemsStorage } from '../storage/domains/work-items/base.js';

export interface PhaseOutcomeReport {
  storage: Pick<WorkItemsStorage, 'get' | 'update'>;
  binding: Pick<FactoryRunBindingRecord, 'id' | 'orgId'>;
  item: Card;
  board: BoardDefinition<string, string>;
  stage: string;
  outcome: BoardPhaseOutcome<string>;
  reason: string;
  details?: string;
  /** The commit the work was at, as the session names it. */
  headSha?: string;
  /** The exit tool call whose result reported the outcome, when it was not reported in words. */
  exit?: { tool: string; toolCallId: string };
  /** More card metadata to write in the same update. */
  metadata?: Record<string, unknown>;
}

/**
 * Records an outcome on the card's current phase, however it was reported: the stamp Factory moves
 * the card on, the per-phase count, and the outcome record (with its commit and details), copied
 * onto the authoring card for a review of its change request. Throws the storage's conflict error
 * when the card changed since `item` was read, for the caller to read it again.
 */
export async function recordPhaseOutcome(report: PhaseOutcomeReport): Promise<OutcomeRecord> {
  const { storage, binding, item, board, stage, outcome, reason, details, headSha } = report;
  const phase = board.phases[stage];
  if (phase?.kind !== 'working') throw new Error(`Phase ${stage} is not a working phase.`);
  const source = workItemSource(item.externalSource);
  const changeRequest = hasPullRequest({ source, workItem: item.workItem })
    ? reviewedChangeRequest({ ...item, source })
    : undefined;
  const pullRequestHead = item.metadata?.pullRequestHeadSha;
  const head =
    headSha ?? (changeRequest && typeof pullRequestHead === 'string' ? pullRequestHead.toLowerCase() : undefined);
  const stamp: ReportedPhaseOutcome = {
    phase: stage,
    outcome: outcome.key,
    to: outcome.to,
    reason,
    source: 'reported',
    at: new Date().toISOString(),
    bindingId: binding.id,
    ...(head !== undefined ? { headSha: head } : {}),
    ...(changeRequest?.number !== undefined ? { changeRequestNumber: changeRequest.number } : {}),
    ...(report.exit ? { exitTool: report.exit.tool, toolCallId: report.exit.toolCallId } : {}),
  };
  // Reporting again in the same visit replaces the earlier report, so it counts once.
  const replaced = reportedPhaseOutcome(item, stage)?.outcome;
  const counts = countOutcome(
    storedOutcomeCounts(item.metadata) ?? legacyOutcomeCounts(item.metadata, boardFlow(board).selfReview) ?? {},
    stage,
    outcome.key,
    replaced,
  );
  const record: OutcomeRecord = {
    outcome: outcome.key,
    label: outcome.label,
    to: outcome.to,
    reason,
    at: stamp.at,
    context: phase.runner.context,
    sentBack: sendsBack(board, stage, outcome),
    ...(details !== undefined ? { details } : {}),
    ...(head !== undefined ? { headSha: head } : {}),
    ...(changeRequest?.number !== undefined ? { changeRequestNumber: changeRequest.number } : {}),
  };
  await storage.update({
    orgId: binding.orgId,
    id: item.id,
    userId: `agent:${binding.id}`,
    expectedRevision: item.revision,
    activeBindingId: binding.id,
    patch: {
      metadata: {
        ...report.metadata,
        [PHASE_OUTCOME_METADATA_KEY]: stamp,
        [OUTCOME_COUNTS_METADATA_KEY]: counts,
        [OUTCOME_RECORDS_METADATA_KEY]: { ...storedOutcomeRecords(item.metadata), [stage]: record },
      },
    },
  });
  // A review of a change request is copied onto the card that authored it, so that card's
  // sessions read what the review said, and at which commit.
  const parent =
    record.context === REVIEW_CONTEXT && record.changeRequestNumber !== undefined && item.parentWorkItemId
      ? await storage.get({ orgId: binding.orgId, id: item.parentWorkItemId })
      : null;
  if (parent) {
    await storage.update({
      orgId: binding.orgId,
      id: parent.id,
      userId: `agent:${binding.id}`,
      patch: {
        metadata: { [OUTCOME_RECORDS_METADATA_KEY]: { ...storedOutcomeRecords(parent.metadata), [stage]: record } },
      },
    });
  }
  return record;
}
