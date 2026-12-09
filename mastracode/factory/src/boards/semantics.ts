import {
  CREATE_CHANGE_REQUEST_TOOL,
  DEFAULT_BOARD_ID,
  isOpenPullRequestSource,
  isPullRequestCard,
  pullRequestSourceNumber,
  pullRequestSources,
  reviewedPullRequest,
  trustedPullRequestSource,
  workItemBranch,
  workItemBranchSource,
} from '@internal/factory-contract';
import type {
  BoardPhaseKind,
  FactoryRuleBoardClosure,
  FactoryRuleBoardFlow,
  FactoryRuleIntakeTarget,
  FactoryRulePhaseContext,
  SourcedItem,
  WorkItemSourceRow,
} from '@internal/factory-contract';
export { sourceExternalId } from '@internal/factory-contract';
import type { Card } from '../storage/domains/work-items/base.js';
import type { MetricsPhaseOutcomes } from '../storage/domains/work-items/metrics.js';
import { REVIEW_CONTEXT } from './define-board.js';
import type { BoardEventIntegration, BoardEventRules, BoardPhase, BoardToolResultRuleHandler } from './define-board.js';
import { workStageCarries } from './legacy-plan-role.js';
import { changeRequestReview } from './phase-outcomes.js';
import type { BoardRegistry, InstalledBoard } from './registry.js';
import { reviewBoard } from './review.js';
import { workBoard } from './work.js';

export interface PhaseSemantics {
  readonly kind: BoardPhaseKind;
  /** Seat that carries a working phase; absent for resting and terminal phases. */
  readonly role?: string;
}

/**
 * Board that owns a work item. Rows created before boards were persisted carry no `board`;
 * they belong to the default board. (Pull requests used to default to the retired Review board;
 * storage reads those rows as the default board, and keeps cards stored on Review there only in a
 * project that still uses it.)
 */
export function boardForWorkItem(item: Pick<Card, 'board'>): string {
  return item.board ?? DEFAULT_BOARD_ID;
}

/**
 * Whether a run in `role` is the one working the card in `stage`: the phase runs in that context.
 * A Work card planned before Planning ran in the `work` context still holds its `plan` session.
 */
export function roleWorksPhase(board: InstalledBoard | undefined, stage: string, role: string): boolean {
  const phase = board?.phases[stage];
  if (phase?.kind !== 'working') return false;
  return phase.runner.context === role || workStageCarries(board, stage, role, undefined) === true;
}

/** Whether a working phase grants a restricted tool to the session working its cards. */
export function grantsTool(phase: BoardPhase<string> | undefined, tool: string): boolean {
  return phase?.kind === 'working' && phase.tools?.some(granted => granted === tool) === true;
}

/** The phase a run in `role` works the card in; none while the card rests or another context works it. */
export function phaseWorkedBy(
  boards: Pick<BoardRegistry, 'get'>,
  item: Pick<Card, 'board' | 'stages'>,
  role: string,
): Extract<BoardPhase<string>, { kind: 'working' }> | undefined {
  const stage = item.stages.length === 1 ? item.stages[0]! : undefined;
  const board = boards.get(boardForWorkItem(item));
  const phase = stage === undefined ? undefined : board?.phases[stage];
  return phase?.kind === 'working' && roleWorksPhase(board, stage!, role) ? phase : undefined;
}

const flows = new WeakMap<object, FactoryRuleBoardFlow>();

/**
 * The phases a board's pull request loop runs through, read from what each phase declares
 * rather than from its key:
 *
 * Only phases running in the {@link REVIEW_CONTEXT} seat count as reviews.
 *
 * - `selfReview`: the first review phase that grants opening a change request
 *   ({@link CREATE_CHANGE_REQUEST_TOOL}): an independent review of the builder's branch that opens
 *   the change request once it approves.
 * - `pullRequestReview`: the first other review phase with an outcome that keeps the card in it: a
 *   change request's review follows the change request rather than moving the card. It takes pull
 *   requests: a pull request's own card is reviewed there, an attached pull request is reviewed
 *   there, and a push or review request re-enters it. Any other review phase is just a step.
 * - `triage`: on a board with a `build` phase, the first working phase that neither builds (runs
 *   in `buildRole`) nor reviews: it sorts new cards before anyone accepts them. A board that
 *   builds nothing has no triage phase.
 * - `build`: the last working phase, in declaration order, that is neither of those and can move
 *   into the review that follows it (`selfReview`, else `pullRequestReview`). Self-review sends
 *   requested changes back here, and its seat (`buildRole`) is woken by pull request feedback.
 *
 * A board without such a review phase has no pull request loop.
 */
export function boardFlow(board: InstalledBoard | undefined): FactoryRuleBoardFlow {
  if (!board) return Object.freeze({});
  const cached = flows.get(board);
  if (cached) return cached;
  const entries = Object.entries(board.phases) as [string, BoardPhase<string>][];
  const reviews = (phase: BoardPhase<string>) => phase.kind === 'working' && phase.runner.context === REVIEW_CONTEXT;
  // Self-review is the review that opens the change request; the pull request review is the first
  // other review phase whose outcomes can keep the card where it is.
  const selfReview = entries.find(([, phase]) => reviews(phase) && grantsTool(phase, CREATE_CHANGE_REQUEST_TOOL))?.[0];
  const pullRequestReview = entries.find(
    ([key, phase]) =>
      reviews(phase) && key !== selfReview && phase.kind === 'working' && phase.outcomes?.some(({ to }) => to === key),
  )?.[0];
  const handoff = selfReview ?? pullRequestReview;
  const build = handoff
    ? entries.findLast(
        ([key, phase]) =>
          phase.kind === 'working' &&
          key !== pullRequestReview &&
          key !== selfReview &&
          board.allowsTransition(key, handoff),
      )?.[0]
    : undefined;
  const buildRole = build ? board.roleForPhase(build) : undefined;
  // Only a board that builds sorts cards first; elsewhere a working phase is just its own step.
  const triage = build
    ? entries.find(
        ([key, phase]) =>
          phase.kind === 'working' &&
          key !== build &&
          phase.runner.context !== REVIEW_CONTEXT &&
          phase.runner.context !== buildRole,
      )?.[0]
    : undefined;
  const terminals = entries.filter(([, phase]) => phase.kind === 'terminal').map(([key]) => key);
  const completed = board.sourceClosed?.completed ?? terminals[0];
  const canceled = board.sourceClosed?.canceled ?? terminals.find(key => key !== completed) ?? completed;
  const ref = (phase: string) => Object.freeze({ phase, title: board.phases[phase]!.name });
  const flow = Object.freeze({
    initialPhase: board.initialPhase,
    ...(completed ? { completed: ref(completed) } : {}),
    ...(canceled ? { canceled: ref(canceled) } : {}),
    ...(triage ? { triage } : {}),
    ...(pullRequestReview ? { pullRequestReview } : {}),
    ...(selfReview ? { selfReview } : {}),
    ...(build ? { build } : {}),
    ...(buildRole ? { buildRole } : {}),
  });
  flows.set(board, flow);
  return flow;
}

/**
 * Where integrations file new items, and where one lands when no intake route takes it: the
 * project's Work board's initial phase, else (a project an app gave only its own boards) the
 * initial phase of its first board in catalog order. Undefined only for a project with no boards.
 */
export function intakeTarget(boards: Pick<BoardRegistry, 'get' | 'values'>): FactoryRuleIntakeTarget | undefined {
  const target = boards.get(DEFAULT_BOARD_ID) ?? boards.values().next().value;
  if (!target) return undefined;
  return Object.freeze({ board: target.id, initialPhase: target.initialPhase });
}

/** {@link intakeTarget} as a rule context field. */
export function withIntakeTarget(boards: Pick<BoardRegistry, 'get' | 'values'>): { intake?: FactoryRuleIntakeTarget } {
  const intake = intakeTarget(boards);
  return intake ? { intake } : {};
}

/** {@link boardFlow} of the board a card sits on. */
export function cardBoardFlow(
  boards: Pick<BoardRegistry, 'get'>,
  item: Pick<Card, 'board'> | undefined,
): FactoryRuleBoardFlow {
  return item ? boardFlow(boards.get(boardForWorkItem(item))) : Object.freeze({});
}

/**
 * Whether a card in `stage` is still waiting for someone to accept it: it rests, or it is being
 * triaged. Approval labels hold only such cards.
 */
export function awaitsAcceptance(board: InstalledBoard | undefined, stage: string): boolean {
  if (!board) return false;
  return board.phaseKind(stage) === 'resting' || stage === boardFlow(board).triage;
}

/** Whether `stage` is the phase where the board reviews pull requests. */
export function isPullRequestReviewPhase(board: InstalledBoard | undefined, stage: string | undefined): boolean {
  const phase = boardFlow(board).pullRequestReview;
  return phase !== undefined && phase === stage;
}

/**
 * Why a move breaks the shape of a card on a board with a pull request loop, or undefined when it
 * does not: a pull request's own card is only reviewed, so it enters no other working phase, and
 * the pull request review phase holds only cards that carry a pull request (their own, or one
 * attached to their issue). `nextPhases` cannot say this: a resting phase may lead to both, and
 * which one fits depends on the card.
 */
export function pullRequestCardRejection(
  board: InstalledBoard,
  card: { readonly standalonePullRequest: boolean; readonly hasPullRequest: boolean },
  toStage: string,
): string | undefined {
  const review = boardFlow(board).pullRequestReview;
  if (!review) return undefined;
  const reviewName = board.phases[review]?.name ?? review;
  if (!card.hasPullRequest && toStage === review) {
    return `${reviewName} holds only cards with a pull request; this work item enters it once a pull request is attached to it.`;
  }
  if (!card.standalonePullRequest || toStage === review || !board.isWorking(toStage)) return undefined;
  const exits = [review, ...Object.keys(board.phases).filter(key => board.isTerminal(key))];
  return `A pull request card is only reviewed on the ${board.name} board; it cannot enter ${toStage}. Move it to ${exits.join(', ')}.`;
}

/** `{ flow }` for spreading into an integration rule context, or `{}` for an unbound evaluation. */
export function withBoardFlow(
  boards: Pick<BoardRegistry, 'get'>,
  item: Pick<Card, 'board'> | undefined,
): { flow?: FactoryRuleBoardFlow } {
  return item ? { flow: cardBoardFlow(boards, item) } : {};
}

/** Whether a card carries a pull or merge request: its own, or one attached to its issue. */
export function hasPullRequest(item: SourcedItem & { readonly source?: string }): boolean {
  return (
    (item.source !== undefined && isPullRequestCard({ source: item.source })) || pullRequestSources(item).length > 0
  );
}

interface SessionedItem {
  readonly sessions: Readonly<Record<string, { readonly branch?: string | null } | undefined>>;
}

type BranchedItem = Pick<Card, 'id' | 'externalSource'> & { readonly workItem: Pick<Card['workItem'], 'metadata'> };

/**
 * Whether a pull request from `headBranch` was opened by the card's own sessions: the head is
 * one of its session branches, or the branch Factory builds the card on (stable even after its
 * session is deleted).
 */
export function cardOwnsBranch(item: SessionedItem & BranchedItem, headBranch: string | undefined): boolean {
  if (!headBranch) return false;
  const buildBranch = workItemBranch({
    id: item.id,
    source: workItemBranchSource(item.externalSource),
    metadata: item.workItem.metadata,
  });
  return buildBranch === headBranch || Object.values(item.sessions).some(session => session?.branch === headBranch);
}

/**
 * The newest open pull request the card's own sessions opened, other than `except`. A branch name
 * is anyone's to pick, so an outsider's pull request on the card's branch name never counts.
 */
export function newestOwnedOpenPullRequestNumber(
  item: SourcedItem & SessionedItem & BranchedItem & { readonly metadata?: Record<string, unknown> | null },
  except?: number,
): number | null {
  const open = pullRequestSources(item).filter(
    source =>
      isOpenPullRequestSource(source) &&
      pullRequestSourceNumber(source) !== except &&
      trustedPullRequestSource(item, source) &&
      typeof source.metadata?.headBranch === 'string' &&
      cardOwnsBranch(item, source.metadata.headBranch),
  );
  return (open.length ? pullRequestSourceNumber(open.at(-1)!) : undefined) ?? null;
}

/** The pull or merge request a card's PR review covers, whichever card shape carries it. */
export interface ReviewedChangeRequest {
  readonly provider: 'github' | 'gitlab';
  readonly number: number | undefined;
  readonly url: string | null;
  readonly headBranch: string | undefined;
  /** The card is the change request's own card rather than an issue card it is attached to. */
  readonly standalone: boolean;
}

/**
 * What a PR review on this card reviews: the card's own change request when the card is one,
 * otherwise the attached one {@link reviewedPullRequest} picks. Undefined for a card with none.
 */
export function reviewedChangeRequest(item: {
  readonly source: string;
  readonly externalSource?: { readonly externalId?: string } | null;
  readonly url?: string | null;
  readonly metadata?: Record<string, unknown> | null;
  readonly workItem: {
    readonly url?: string | null;
    readonly metadata?: Record<string, unknown> | null;
    readonly sources?: readonly WorkItemSourceRow[];
  };
}): ReviewedChangeRequest | undefined {
  if (isPullRequestCard(item)) {
    const metadata = item.workItem.metadata ?? {};
    const gitlab = item.source === 'gitlab-pr';
    const value = (gitlab ? metadata.gitlabMergeRequestIid : metadata.githubPullRequestNumber) ?? metadata.number;
    // A GitHub key ends in its number (`github-pr:34`); a GitLab key is encoded, so its digits mean nothing.
    const keyed = gitlab ? undefined : Number(trailingDigits(item.externalSource?.externalId ?? '') ?? Number.NaN);
    const number = typeof value === 'number' ? value : keyed;
    return {
      provider: gitlab ? 'gitlab' : 'github',
      number: number !== undefined && Number.isInteger(number) && number > 0 ? number : undefined,
      url: item.url ?? item.workItem.url ?? null,
      headBranch: typeof metadata.headBranch === 'string' ? metadata.headBranch : undefined,
      standalone: true,
    };
  }
  const source = reviewedPullRequest(item);
  if (!source) return undefined;
  return {
    provider: source.integrationId === 'gitlab' ? 'gitlab' : 'github',
    number: pullRequestSourceNumber(source),
    url: source.url ?? null,
    headBranch: typeof source.metadata?.headBranch === 'string' ? source.metadata.headBranch : undefined,
    standalone: false,
  };
}

/** Whether a review already recorded an outcome on `change` ({@link changeRequestReview}). */
export function hasRecordedReview(
  item: Parameters<typeof reviewedChangeRequest>[0],
  change: Pick<ReviewedChangeRequest, 'number'> | undefined = reviewedChangeRequest(item),
): boolean {
  return changeRequestReview(item.metadata, change) !== undefined;
}

/**
 * Whether the rule's card carries a change request its board reviews: the card has one, and its
 * board has a phase that takes pull requests ({@link boardFlow}).
 */
export function reviewsPullRequest(context: {
  readonly flow?: Pick<FactoryRuleBoardFlow, 'pullRequestReview'>;
  readonly item?: SourcedItem & { readonly source: string };
}): boolean {
  return context.flow?.pullRequestReview !== undefined && context.item !== undefined && hasPullRequest(context.item);
}

/**
 * What the installed board says `phase` means. Returns undefined when the board is not
 * installed or does not declare the phase; callers must fail closed on undefined rather
 * than guess from the phase name.
 */
export function resolvePhaseSemantics(
  boards: BoardRegistry,
  boardId: string,
  phase: string,
): PhaseSemantics | undefined {
  const board = boards.get(boardId);
  const kind = board?.phaseKind(phase);
  if (!board || !kind) return undefined;
  const role = board.roleForPhase(phase);
  return role === undefined ? { kind } : { kind, role };
}

/**
 * Tool-result rule the installed board declares for `toolName`. Undefined when the board is
 * not installed or declares no rule for the tool; callers must run nothing in that case.
 */
export function resolveBoardToolRule(
  boards: BoardRegistry,
  boardId: string,
  toolName: string,
): BoardToolResultRuleHandler | undefined {
  return boards.get(boardId)?.tools[toolName]?.onResult;
}

/**
 * Integration event handlers the installed board declares for cards on it, or undefined when the
 * card is unbound, the board is not installed, or it declares none for this integration. Within the
 * map, `null` means the board switched that event off for its cards.
 */
export function boardEventHandlers<I extends BoardEventIntegration>(
  boards: Pick<BoardRegistry, 'get'>,
  boardId: string | undefined,
  integration: I,
): BoardEventRules[I] | undefined {
  return boardId === undefined ? undefined : boards.get(boardId)?.events[integration];
}

/**
 * Board whose event handlers answer an integration evaluation: the bound card's board, except on
 * the evaluation that files a pull request's own Review card, which is about a card that does
 * not exist yet.
 */
export function eventBoardId(context: {
  readonly item?: unknown;
  readonly board?: string;
  readonly pullRequestIntake?: boolean;
}): string | undefined {
  return context.item && !context.pullRequestIntake ? context.board : undefined;
}

/** What a card's single current phase means on its installed board, for integration rule contexts. */
export function rulePhaseContext(
  boards: Pick<BoardRegistry, 'get'>,
  item: Pick<Card, 'board' | 'externalSource' | 'stages'>,
): FactoryRulePhaseContext | undefined {
  const stage = item.stages.length === 1 ? item.stages[0] : undefined;
  if (!stage) return undefined;
  const board = boards.get(boardForWorkItem(item));
  const kind = board?.phaseKind(stage);
  if (!board || !kind) return undefined;
  const context = board.roleForPhase(stage);
  const phase = board.phases[stage];
  const tools = phase?.kind === 'working' ? phase.tools : undefined;
  return Object.freeze({
    id: stage,
    kind,
    ...(context === undefined ? {} : { context, role: context }),
    nextPhases: Object.freeze([...(phase?.nextPhases ?? [])]),
    ...(tools?.length ? { tools: Object.freeze([...tools]) } : {}),
  });
}

/**
 * Whether a persisted card has finished, judged by the board it sits on: the installed board's
 * phase kind first, then, for rows whose board is not installed, the phase kinds of the default
 * board Factory seeds or of the retired Review board. Unknown boards or phases are never terminal,
 * so a card is only ever released from ownership on the board's own say-so.
 */
export function isTerminalWorkItem(
  boards: BoardRegistry,
  item: Pick<Card, 'board' | 'externalSource' | 'stages'>,
): boolean {
  const semantics = workItemPhaseSemantics(boards, item);
  if (semantics) return semantics.kind === 'terminal';
  const board = boardForWorkItem(item);
  if (boards.has(board)) return false;
  const seed = board === DEFAULT_BOARD_ID ? workBoard : board === reviewBoard.id ? reviewBoard : undefined;
  const stage = item.stages.length === 1 ? item.stages[0] : undefined;
  return stage !== undefined && seed !== undefined && seed.isTerminal(stage);
}

/** Semantics of the single stage a work item currently occupies; undefined for multi-stage rows. */
export function workItemPhaseSemantics(
  boards: BoardRegistry,
  item: Pick<Card, 'board' | 'externalSource' | 'stages'>,
): PhaseSemantics | undefined {
  const stage = item.stages.length === 1 ? item.stages[0] : undefined;
  if (!stage) return undefined;
  return resolvePhaseSemantics(boards, boardForWorkItem(item), stage);
}

/**
 * Flow-metric outcomes of each board's phases: the phase the board closes completed sources into
 * (else its first terminal phase) completes a card, other terminal phases cancel it, resting
 * phases queue it, and anything else (working, or a phase the board no longer declares) is in
 * flight.
 */
export function boardPhaseOutcomes(boards: Pick<BoardRegistry, 'get'>): MetricsPhaseOutcomes {
  return (item, stage) => {
    const board = boards.get(boardForWorkItem(item));
    const kind = board?.phaseKind(stage);
    if (!board || kind === undefined || kind === 'working') return 'pipeline';
    if (kind === 'resting') return 'queued';
    const completed = board.sourceClosed?.completed ?? Object.keys(board.phases).find(key => board.isTerminal(key));
    return stage === completed ? 'completed' : 'canceled';
  };
}

/**
 * Where source-closed rules send a persisted card: the `sourceClosed` mapping its installed
 * board declares, plus whether the card already sits in a terminal phase. Undefined when the
 * board is not installed or declares no mapping, so closing the source leaves the card alone.
 */
export function resolveBoardClosure(
  boards: BoardRegistry,
  item: Pick<Card, 'board' | 'externalSource' | 'stages'>,
): FactoryRuleBoardClosure | undefined {
  const board = boards.get(boardForWorkItem(item));
  if (!board?.sourceClosed) return undefined;
  const { completed, canceled } = board.sourceClosed;
  return {
    boardTitle: board.name,
    completed: { phase: completed, title: board.phases[completed]!.name },
    canceled: { phase: canceled, title: board.phases[canceled]!.name },
    itemTerminal: item.stages.some(stage => board.isTerminal(stage)),
  };
}

/** Rule-context fragment carrying the card's `boardClosure`, empty when the board declares none. */
export function withBoardClosure(
  boards: BoardRegistry,
  item: Pick<Card, 'board' | 'externalSource' | 'stages'>,
): { boardClosure?: FactoryRuleBoardClosure } {
  const boardClosure = resolveBoardClosure(boards, item);
  return boardClosure ? { boardClosure } : {};
}

/** `{ phase }` for spreading into an integration rule context, or `{}` when the phase is unknown. */
export function rulePhaseField(
  boards: Pick<BoardRegistry, 'get'>,
  item: Pick<Card, 'board' | 'externalSource' | 'stages'>,
): { readonly phase?: FactoryRulePhaseContext } {
  const phase = rulePhaseContext(boards, item);
  return phase ? { phase } : {};
}

/**
 * The change request a review session on this card may publish checks for: the card's own one,
 * or, for an issue card in its board's pull request review phase, the pull request attached to it.
 */
export function boundChangeRequestNumber(boards: Pick<BoardRegistry, 'get'>, item: Card): string | undefined {
  const source = workItemBranchSource(item.externalSource);
  const own = isPullRequestCard({ source });
  if (!own && (item.stages.length !== 1 || cardBoardFlow(boards, item).pullRequestReview !== item.stages[0])) {
    return undefined;
  }
  // The key's own digits first, as the provider names the pull request (`github-pr:007`).
  if (source === 'github-pr') {
    const keyed = trailingDigits(item.externalSource?.externalId ?? '');
    const facts = item.workItem.metadata?.githubPullRequestNumber ?? item.workItem.metadata?.number;
    if (keyed !== undefined && typeof facts !== 'number') return keyed;
  }
  const number = reviewedChangeRequest({ ...item, source })?.number;
  return number === undefined ? undefined : String(number);
}

/** The run of digits ending `value`, scanned from the end so it stays linear (unlike an unanchored `/(\d+)$/`). */
function trailingDigits(value: string): string | undefined {
  let start = value.length;
  while (start > 0 && value.charCodeAt(start - 1) >= 48 && value.charCodeAt(start - 1) <= 57) start--;
  return start < value.length ? value.slice(start) : undefined;
}
