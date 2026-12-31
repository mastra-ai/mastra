import { boardIdOf, CREATE_CHANGE_REQUEST_TOOL, DEFAULT_BOARD_ID } from '@internal/factory-contract';
import type { InstalledBoardInfo } from '@mastra/client-js';

import type { PhaseLook } from '../board/board-icons';

/** A board as the catalog sends it: its phases. */
export type BoardInfo = Pick<InstalledBoardInfo, 'id' | 'title' | 'initialPhase' | 'phases'> &
  Partial<Pick<InstalledBoardInfo, 'name'>>;

type BoardPhaseInfo = InstalledBoardInfo['phases'][number];

/** The catalog entry for a card's board, once the catalog has loaded. */
export function boardOf<T extends { id: string }>(
  boards: readonly T[] | undefined,
  item: { board?: string | null },
): T | undefined {
  const id = boardIdOf(item);
  return boards?.find(board => board.id === id);
}

export function phaseOf(board: BoardInfo | undefined, phase: string): BoardPhaseInfo | undefined {
  return board?.phases.find(candidate => candidate.id === phase);
}

export function phaseKindOf(board: BoardInfo | undefined, phase: string) {
  return phaseOf(board, phase)?.kind;
}

/** Whether the board lets a card move straight from `from` to `to`. */
export function allowsMove(board: BoardInfo, from: string, to: string): boolean {
  if (from === to) return true;
  const phase = phaseOf(board, from);
  return phase?.nextPhases?.includes(to) === true || phase?.transitions.some(t => t.to === to) === true;
}

/** The session context review phases run in. */
const REVIEW_CONTEXT = 'review';

/** Which phase plays each part of the pull request loop; a part the board has no phase for is absent. */
export interface BoardParts {
  triage?: string;
  build?: string;
  selfReview?: string;
  pullRequestReview?: string;
  completed?: string;
  canceled?: string;
}

/**
 * The parts of the pull request loop a board's phases play, read from what they declare, as Factory
 * reads them: self-review is the review phase that grants opening a change request (the one ending with
 * `factory_self_review` when several do), pull request review the
 * other review phase with an outcome that keeps the card in it, build the last working phase that
 * moves into a review, triage the first working phase in neither of their contexts, completed the
 * board's first terminal phase and canceled the next one, or completed again when it has only one.
 */
export function boardParts(board: BoardInfo | undefined): BoardParts {
  if (!board) return {};
  const contextOf = (phase: BoardPhaseInfo) => phase.context ?? phase.role;
  const working = board.phases.filter(phase => phase.kind === 'working');
  const reviews = working.filter(phase => contextOf(phase) === REVIEW_CONTEXT);
  // The phase ending with `factory_self_review` keeps the part when an earlier review phase also grants the tool.
  const granting = reviews.filter(phase => phase.tools?.includes(CREATE_CHANGE_REQUEST_TOOL));
  const endsWith = (tool: string) => granting.find(phase => phase.exitTool?.id === tool);
  const selfReview = (endsWith('factory_self_review') ?? endsWith(CREATE_CHANGE_REQUEST_TOOL) ?? granting[0])?.id;
  const pullRequestReview = reviews.find(
    phase => phase.id !== selfReview && phase.outcomes?.some(outcome => outcome.to === phase.id),
  )?.id;
  const build = working.findLast(
    phase => contextOf(phase) !== REVIEW_CONTEXT && reviews.some(review => allowsMove(board, phase.id, review.id)),
  );
  const buildContext = build ? contextOf(build) : undefined;
  const triage = build
    ? working.find(phase => contextOf(phase) !== REVIEW_CONTEXT && contextOf(phase) !== buildContext)?.id
    : undefined;
  const [completed, canceled = completed] = board.phases
    .filter(phase => phase.kind === 'terminal')
    .map(phase => phase.id);
  const parts = { triage, build: build?.id, selfReview, pullRequestReview, completed, canceled };
  return Object.fromEntries(Object.entries(parts).filter(([, phase]) => phase !== undefined));
}

export interface BoardLoop {
  /** The resting phase new cards land in. */
  rest: string;
  triage?: { phase: string; context: string };
  /** A working phase that runs in the build phase's context before it, such as Work's Planning. */
  plan?: { phase: string; context: string };
  build?: { phase: string; context: string };
  selfReview?: string;
  pullRequestReview?: string;
  completed?: string;
  canceled?: string;
  /** Working phases in column order, so a parked card resumes in the deepest one it reached. */
  working: readonly string[];
}

/** The loop a board runs, read from the parts the server named; undefined when the board runs none. */
export function boardLoop(board: BoardInfo | undefined): BoardLoop | undefined {
  if (!board) return undefined;
  const flow = boardParts(board);
  if (flow.build === undefined && flow.pullRequestReview === undefined) return undefined;
  const contextOf = (phase: string | undefined) =>
    phase === undefined ? undefined : (phaseOf(board, phase)?.context ?? phaseOf(board, phase)?.role);
  const seat = (phase: string | undefined) => {
    const context = contextOf(phase);
    return phase === undefined || context === undefined ? undefined : { phase, context };
  };
  const build = seat(flow.build);
  const plan = build
    ? board.phases.find(
        phase =>
          phase.kind === 'working' &&
          phase.id !== build.phase &&
          (phase.context ?? phase.role) === build.context &&
          allowsMove(board, phase.id, build.phase),
      )?.id
    : undefined;
  return {
    rest: board.initialPhase,
    ...(seat(flow.triage) ? { triage: seat(flow.triage) } : {}),
    ...(seat(plan) ? { plan: seat(plan) } : {}),
    ...(build ? { build } : {}),
    ...(flow.selfReview ? { selfReview: flow.selfReview } : {}),
    ...(flow.pullRequestReview ? { pullRequestReview: flow.pullRequestReview } : {}),
    ...(flow.completed ? { completed: flow.completed } : {}),
    ...(flow.canceled ? { canceled: flow.canceled } : {}),
    working: board.phases.filter(phase => phase.kind === 'working').map(phase => phase.id),
  };
}

/** What a phase of the board is drawn from: its stored icon and its kind. Empty when the board does not have it. */
export function phaseLookOf(board: BoardInfo | undefined, stage: string): PhaseLook {
  const phase = phaseOf(board, stage);
  return { kind: phase?.kind, icon: phase?.icon };
}
