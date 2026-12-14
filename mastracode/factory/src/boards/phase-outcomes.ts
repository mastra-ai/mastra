import {
  isPullRequestCard,
  pointedPullRequest,
  pullRequestSourceNumber,
  trustedPullRequestSource,
  workingPullRequest,
  workItemSource,
} from '@internal/factory-contract';

import type { Card } from '../storage/domains/work-items/base.js';
import { REVIEW_CONTEXT } from './define-board.js';
import type { BoardDefinition, BoardPhaseOutcome } from './define-board.js';
import { exitToolSucceeded, PHASE_EXIT_METADATA_KEY } from './phase-automation.js';
import { cardOwnsBranch } from './semantics.js';

/**
 * Card metadata holding the outcome the session working the card reported on its phase:
 * `{ phase, outcome, to, reason, source, at, bindingId }`. Factory moves the card once that
 * session's run ends.
 */
export const PHASE_OUTCOME_METADATA_KEY = 'phaseOutcome';

/** How the session reported its outcome: with `factory_report_outcome`, or through a verdict tool. */
export type PhaseOutcomeSource = 'reported' | 'verdict';

export interface ReportedPhaseOutcome {
  phase: string;
  outcome: string;
  to: string;
  reason: string;
  source: PhaseOutcomeSource;
  at: string;
  bindingId: string;
  /** The commit the card's work was at when the outcome was reported, when Factory knows it. */
  headSha?: string;
  /** The change request the outcome covers, on a card carrying one. */
  changeRequestNumber?: number;
  /** The exit tool whose result reported the outcome, when it was not reported in words. */
  exitTool?: string;
  /** That exit tool's call, so a result read again records once. */
  toolCallId?: string;
}

/**
 * Card metadata counting the outcomes reported on each phase since a person last moved the card:
 * `{ [phase]: { [outcome]: count } }`. A skill reads it from the factory-phase signal to cap a
 * loop (self-review parking after its round limit); Factory only counts.
 */
export const OUTCOME_COUNTS_METADATA_KEY = 'outcomeCounts';

export type OutcomeCounts = Record<string, Record<string, number>>;

/** The outcome counts the card's metadata holds; undefined when it holds none. */
export function storedOutcomeCounts(metadata: Record<string, unknown> | null | undefined): OutcomeCounts | undefined {
  const value = metadata?.[OUTCOME_COUNTS_METADATA_KEY];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const counts: OutcomeCounts = {};
  for (const [phase, outcomes] of Object.entries(value)) {
    if (!outcomes || typeof outcomes !== 'object' || Array.isArray(outcomes)) continue;
    const phaseCounts: Record<string, number> = {};
    for (const [outcome, count] of Object.entries(outcomes)) {
      if (typeof count === 'number' && Number.isInteger(count) && count > 0) phaseCounts[outcome] = count;
    }
    counts[phase] = phaseCounts;
  }
  return counts;
}

/** `counts` with one more `outcome` on `phase`, less the `replaced` report this one supersedes. */
export function countOutcome(counts: OutcomeCounts, phase: string, outcome: string, replaced?: string): OutcomeCounts {
  const phaseCounts = { ...counts[phase] };
  const countOf = (key: string) => (Object.hasOwn(phaseCounts, key) ? phaseCounts[key]! : 0);
  const earlier = replaced === undefined ? 0 : countOf(replaced);
  if (replaced !== undefined && earlier > 0) {
    if (earlier === 1) delete phaseCounts[replaced];
    else phaseCounts[replaced] = earlier - 1;
  }
  phaseCounts[outcome] = countOf(outcome) + 1;
  return { ...counts, [phase]: phaseCounts };
}

/**
 * Card metadata keeping the last outcome reported on each phase, `{ [phase]: OutcomeRecord }`.
 * Unlike {@link PHASE_OUTCOME_METADATA_KEY}, which the next phase's report replaces, a phase's
 * record stays until that phase reports again: it is what the review of a change request said,
 * and at which commit.
 */
export const OUTCOME_RECORDS_METADATA_KEY = 'outcomeRecords';

export interface OutcomeRecord {
  outcome: string;
  label: string;
  to: string;
  reason: string;
  at: string;
  /** The runner context of the phase the outcome was reported on. */
  context: string;
  /** The outcome sent the card from a review back to a phase that works on it. */
  sentBack: boolean;
  /** What the session working the next phase needs to act on the outcome, in Markdown. */
  details?: string;
  headSha?: string;
  changeRequestNumber?: number;
}

/** The outcome records the card's metadata holds, by phase. */
export function storedOutcomeRecords(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, OutcomeRecord> {
  const value = metadata?.[OUTCOME_RECORDS_METADATA_KEY];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const records: Record<string, OutcomeRecord> = {};
  for (const [phase, record] of Object.entries(value)) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
    const fields = record as Record<string, unknown>;
    if (['outcome', 'label', 'to', 'reason', 'at', 'context'].some(field => typeof fields[field] !== 'string'))
      continue;
    if (typeof fields.sentBack !== 'boolean') continue;
    // Optional fields of the wrong type are dropped, so a reader can trust the ones it gets.
    const { details, headSha, changeRequestNumber, ...required } = fields;
    records[phase] = {
      ...(required as unknown as OutcomeRecord),
      ...(typeof details === 'string' ? { details } : {}),
      ...(typeof headSha === 'string' ? { headSha } : {}),
      ...(typeof changeRequestNumber === 'number' && Number.isInteger(changeRequestNumber)
        ? { changeRequestNumber }
        : {}),
    };
  }
  return records;
}

/**
 * The card's outcome records without the reviews of change request `number`, once it merged:
 * a merge settles its review. Undefined when the card holds no such review.
 */
export function settledOutcomeRecords(
  metadata: Record<string, unknown> | null | undefined,
  number: number,
): Record<string, OutcomeRecord> | undefined {
  const records = storedOutcomeRecords(metadata);
  const kept = Object.fromEntries(
    Object.entries(records).filter(
      ([, record]) => record.context !== REVIEW_CONTEXT || record.changeRequestNumber !== number,
    ),
  );
  return Object.keys(kept).length === Object.keys(records).length ? undefined : kept;
}

/**
 * Whether `outcome`, reported on `phaseId`, sends the card from a review back to be worked on:
 * the phase reviews (its runner context is `review`) and the outcome goes to a working phase
 * that does not.
 */
export function sendsBack(
  board: OutcomeBoard,
  phaseId: string,
  outcome: Pick<BoardPhaseOutcome<string>, 'to'>,
): boolean {
  const from = board.phases[phaseId];
  const to = board.phases[outcome.to];
  return (
    from?.kind === 'working' &&
    from.runner.context === REVIEW_CONTEXT &&
    to?.kind === 'working' &&
    to.runner.context !== REVIEW_CONTEXT
  );
}

/** What the latest review of a change request said, and at which commit. */
export interface ChangeRequestReview {
  /** The outcome's label, or the verdict a card recorded before reviews ended with outcomes. */
  label: string;
  /** Set only for a verdict recorded before reviews ended with outcomes: `label` is that verdict. */
  verdict?: true;
  sentBack: boolean;
  headSha?: string;
  at?: string;
  changeRequestNumber?: number;
}

/**
 * The latest review recorded on the card for `change`: the newest outcome a `review`-context
 * phase reported on it, or the verdict a card recorded before reviews ended with outcomes. An
 * issue card can carry several change requests, so a review of another one doesn't count. Only
 * outcomes reported on a change request count; a verdict stamped before verdicts named their
 * change request covers the card. Given `phases`, only outcomes those phases reported count.
 */
export function changeRequestReview(
  metadata: Record<string, unknown> | null | undefined,
  change: { number?: number } | undefined,
  phases?: readonly string[],
): ChangeRequestReview | undefined {
  const covers = (number: unknown) =>
    typeof number !== 'number' || change?.number === undefined || number === change.number;
  const candidates: ChangeRequestReview[] = Object.entries(storedOutcomeRecords(metadata))
    .filter(([phase]) => phases === undefined || phases.includes(phase))
    .map(([, record]) => record)
    .filter(record => record.context === REVIEW_CONTEXT && record.changeRequestNumber !== undefined)
    .filter(record => covers(record.changeRequestNumber))
    .map(record => ({
      label: record.label,
      sentBack: record.sentBack,
      at: record.at,
      ...(record.headSha ? { headSha: record.headSha } : {}),
      ...(record.changeRequestNumber !== undefined ? { changeRequestNumber: record.changeRequestNumber } : {}),
    }));
  const verdict = metadata?.reviewVerdict;
  if (typeof verdict === 'string' && covers(metadata?.reviewedPullRequestNumber)) {
    const headSha = metadata?.reviewedHeadSha;
    const at = metadata?.reviewedAt;
    const number = metadata?.reviewedPullRequestNumber;
    candidates.push({
      label: verdict,
      verdict: true,
      sentBack: verdict === 'request changes',
      ...(typeof headSha === 'string' ? { headSha: headSha.toLowerCase() } : {}),
      ...(typeof at === 'string' ? { at } : {}),
      ...(typeof number === 'number' ? { changeRequestNumber: number } : {}),
    });
  }
  const time = (review: ChangeRequestReview) => (review.at ? Date.parse(review.at) : Number.NEGATIVE_INFINITY);
  return candidates.reduce<ChangeRequestReview | undefined>(
    (latest, review) => (!latest || time(review) > time(latest) ? review : latest),
    undefined,
  );
}

type OutcomeBoard = Pick<BoardDefinition<string, string>, 'phases'>;

/** The outcomes the session working `phaseId` may report: the phase's own, else one per next phase. */
export function phaseOutcomes(board: OutcomeBoard, phaseId: string): readonly BoardPhaseOutcome<string>[] {
  const phase = board.phases[phaseId];
  if (phase?.kind !== 'working') return [];
  if (phase.outcomes) return phase.outcomes;
  return phase.nextPhases
    .filter(to => to !== phaseId)
    .map(to => ({ key: to, label: board.phases[to]?.name ?? to, to }));
}

/** How an exit tool's call ended, when it ended the phase: it ran and approved, or it was refused. */
export type ExitResult = 'approved' | 'refused';

/**
 * The outcome a phase's exit tool reports for `result`: the one its `exitTool.approved` or
 * `exitTool.refused` names. Undefined for a refusal the phase maps to no outcome: the card stays.
 */
export function exitResultOutcome(
  board: OutcomeBoard,
  phaseId: string,
  result: ExitResult,
): BoardPhaseOutcome<string> | undefined {
  const phase = board.phases[phaseId];
  const key = phase?.kind === 'working' ? phase.exitTool?.[result] : undefined;
  return key === undefined ? undefined : phaseOutcomes(board, phaseId).find(outcome => outcome.key === key);
}

/** When the card entered its current visit to `stage`; undefined when it is not there. */
function enteredAt(item: Pick<Card, 'stageHistory'>, stage: string): number | undefined {
  const entry = item.stageHistory.findLast(candidate => candidate.stage === stage && candidate.exitedAt === undefined);
  return entry ? Date.parse(entry.enteredAt) : undefined;
}

/** The outcome reported on the card's current visit to `stage`; an outcome from an earlier visit is undefined. */
export function reportedPhaseOutcome(
  item: Pick<Card, 'metadata' | 'stageHistory'>,
  stage: string,
): ReportedPhaseOutcome | undefined {
  const value: unknown = item.metadata?.[PHASE_OUTCOME_METADATA_KEY];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const stamp = value as Record<string, unknown>;
  const fields = ['phase', 'outcome', 'to', 'reason', 'source', 'at', 'bindingId'] as const;
  if (fields.some(field => typeof stamp[field] !== 'string')) return undefined;
  const outcome = stamp as unknown as ReportedPhaseOutcome;
  if (outcome.phase !== stage) return undefined;
  const entered = enteredAt(item, stage);
  return entered !== undefined && Date.parse(outcome.at) >= entered ? outcome : undefined;
}

/** An outcome the card's current phase holds, ready to be applied as a move. */
export interface PendingPhaseOutcome {
  outcome: string;
  label: string;
  to: string;
  reason: string;
  /** When it was reported: with the card, it names this report among every other. */
  at: string;
  /** The exit tool whose result reported it, when it was not reported in words. */
  exitTool?: string;
}

/**
 * The outcome the session working the card reported on its current phase, latest first: a
 * reported outcome, or the one the phase's exit tool reports by succeeding. Undefined when there
 * is none, or when the reported one no longer names an outcome the phase allows.
 */
export function pendingPhaseOutcome(
  board: OutcomeBoard,
  item: Pick<Card, 'metadata' | 'stageHistory' | 'stages'>,
): PendingPhaseOutcome | undefined {
  if (item.stages.length !== 1) return undefined;
  const stage = item.stages[0]!;
  const phase = board.phases[stage];
  if (phase?.kind !== 'working') return undefined;
  const reported = reportedPhaseOutcome(item, stage);
  const exitTool = phase.exitTool?.id;
  const exited = exitTool !== undefined && exitToolSucceeded(item, stage, exitTool);
  const exitStamp = exited
    ? String((item.metadata?.[PHASE_EXIT_METADATA_KEY] as { at?: unknown } | undefined)?.at)
    : undefined;
  const exitAt = exitStamp === undefined ? undefined : Date.parse(exitStamp);
  if (reported && (exitAt === undefined || Date.parse(reported.at) >= exitAt)) {
    // A verdict names its destination; a reported outcome must still be one the phase allows.
    const declared = phaseOutcomes(board, stage).find(outcome => outcome.key === reported.outcome);
    if (reported.source === 'verdict') {
      return {
        outcome: reported.outcome,
        label: declared?.label ?? reported.outcome,
        to: reported.to,
        reason: reported.reason,
        at: reported.at,
      };
    }
    return declared
      ? {
          outcome: declared.key,
          label: declared.label,
          to: declared.to,
          reason: reported.reason,
          at: reported.at,
          ...(reported.exitTool !== undefined ? { exitTool: reported.exitTool } : {}),
        }
      : undefined;
  }
  if (exitStamp === undefined) return undefined;
  const implicit = exitResultOutcome(board, stage, 'approved');
  return implicit
    ? {
        outcome: implicit.key,
        label: implicit.label,
        to: implicit.to,
        reason: `${exitTool} succeeded.`,
        at: exitStamp,
        exitTool,
      }
    : undefined;
}

/**
 * Whether the card's review covers a change request someone other than Factory opened: Factory's
 * own come from the card's sessions, on the card's branch. A card whose session opened one points
 * at it before it holds its source; a card with none (a self-review before the change request is
 * opened) covers no one else's.
 */
function reviewsOthersChangeRequest(
  item: Pick<Card, 'id' | 'externalSource' | 'metadata' | 'workItem' | 'sessions'>,
): boolean {
  const pointer = pointedPullRequest(item);
  const working = workingPullRequest(item);
  if (!working) return false;
  if (pointer !== undefined && pullRequestSourceNumber(working) !== pointer) return false;
  const headBranch = working.metadata?.headBranch;
  return !(
    trustedPullRequestSource(item, working) &&
    typeof headBranch === 'string' &&
    cardOwnsBranch(item, headBranch)
  );
}

/**
 * Whether an outcome leaves the card where it is: it names the card's own phase, or a review
 * reported it and either the card is itself a change request (it follows its change request's
 * state) or the outcome sends it to a working phase while the change request is someone else's:
 * Factory's builder works only on change requests Factory opened.
 */
export function outcomeStays(
  board: OutcomeBoard,
  item: Pick<Card, 'id' | 'externalSource' | 'stages' | 'metadata' | 'workItem' | 'sessions'>,
  outcome: { to: string },
): boolean {
  const stage = item.stages.length === 1 ? item.stages[0]! : undefined;
  if (stage === undefined || outcome.to === stage) return true;
  const phase = board.phases[stage];
  if (phase?.kind !== 'working' || phase.runner.context !== REVIEW_CONTEXT) return false;
  if (isPullRequestCard({ source: workItemSource(item.externalSource) })) return true;
  return board.phases[outcome.to]?.kind === 'working' && reviewsOthersChangeRequest(item);
}
