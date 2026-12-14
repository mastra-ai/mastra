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
  workItemSource,
} from '@internal/factory-contract';
import type {
  BoardPhaseKind,
  FactoryRuleIntakeTarget,
  FactoryRulePhaseContext,
  FactoryRulePullRequestLoop,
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

function reviews(phase: BoardPhase<string> | undefined): boolean {
  return phase?.kind === 'working' && phase.runner.context === REVIEW_CONTEXT;
}

function phaseEntries(board: InstalledBoard): [string, BoardPhase<string>][] {
  return Object.entries(board.phases) as [string, BoardPhase<string>][];
}

/**
 * The board's self-review: a review-context phase that grants opening a change request
 * ({@link CREATE_CHANGE_REQUEST_TOOL}), preferring the one that ends with `factory_self_review`, then one ending with opening it, so
 * granting the tool to an earlier review phase doesn't take the part from it; otherwise the first.
 * It reviews the author's branch and opens the change request once it approves.
 */
export function selfReviewPhase(board: InstalledBoard | undefined): string | undefined {
  if (!board) return undefined;
  const granting = phaseEntries(board).filter(
    ([, phase]) => reviews(phase) && grantsTool(phase, CREATE_CHANGE_REQUEST_TOOL),
  );
  const endsWith = (tool: string) =>
    granting.find(([, phase]) => phase.kind === 'working' && phase.exitTool?.id === tool);
  return (endsWith(SELF_REVIEW_EXIT_TOOL) ?? endsWith(CREATE_CHANGE_REQUEST_TOOL) ?? granting[0])?.[0];
}

const SELF_REVIEW_EXIT_TOOL = 'factory_self_review';

/**
 * The phase that takes pull requests: the first review-context phase, other than self-review, with an outcome that keeps the card in it. A change request's review follows the change
 * request rather than moving the card. Any other review phase is just a step.
 */
export function pullRequestReviewPhase(board: InstalledBoard | undefined): string | undefined {
  if (!board) return undefined;
  const selfReview = selfReviewPhase(board);
  return phaseEntries(board).find(
    ([key, phase]) =>
      key !== selfReview && reviews(phase) && phase.kind === 'working' && phase.outcomes?.some(({ to }) => to === key),
  )?.[0];
}

/**
 * The phase the board's reviewed work is made in: the last working phase, in declaration order,
 * that runs outside review and can move into a review-context phase. A board with no such phase
 * reviews nothing it makes.
 */
export function authoringPhase(board: InstalledBoard | undefined): string | undefined {
  if (!board) return undefined;
  const entries = phaseEntries(board);
  const reviewKeys = entries.filter(([, phase]) => reviews(phase)).map(([key]) => key);
  return entries.findLast(
    ([key, phase]) =>
      phase.kind === 'working' &&
      phase.runner.context !== REVIEW_CONTEXT &&
      reviewKeys.some(review => board.allowsTransition(key, review)),
  )?.[0];
}

/**
 * On a board with an {@link authoringPhase}, the first working phase running in neither review nor
 * the authoring phase's context: it sorts new cards before anyone hands them on. A board that makes
 * nothing for review has no such phase; there a working phase is just its own step.
 */
export function triagePhase(board: InstalledBoard | undefined): string | undefined {
  const authoring = authoringPhase(board);
  if (!board || authoring === undefined) return undefined;
  const authorContext = board.contextForPhase(authoring);
  return phaseEntries(board).find(
    ([key, phase]) =>
      phase.kind === 'working' &&
      key !== authoring &&
      phase.runner.context !== REVIEW_CONTEXT &&
      phase.runner.context !== authorContext,
  )?.[0];
}

/**
 * Which terminal phases read as finished work and which as dropped work: the board's first terminal
 * phase is completed, and the next one canceled.
 */
export function closingPhases(board: InstalledBoard): { completed?: string; canceled?: string } {
  const terminals = phaseEntries(board)
    .filter(([, phase]) => phase.kind === 'terminal')
    .map(([key]) => key);
  const completed = terminals[0];
  const canceled = terminals.find(key => key !== completed) ?? completed;
  return { ...(completed ? { completed } : {}), ...(canceled ? { canceled } : {}) };
}

const loops = new WeakMap<object, Omit<FactoryRulePullRequestLoop, 'authorContext'>>();

function boardPullRequestLoop(board: InstalledBoard): Omit<FactoryRulePullRequestLoop, 'authorContext'> {
  const cached = loops.get(board);
  if (cached) return cached;
  const pullRequestReview = pullRequestReviewPhase(board);
  const entries = phaseEntries(board);
  const authors = (key: string, phase: BoardPhase<string>) => phase.kind === 'working' && !reviews(phase) && key;
  const authorPhases = pullRequestReview
    ? entries
        .filter(([key, phase]) => authors(key, phase) && board.allowsTransition(key, pullRequestReview))
        .map(([key]) => key)
    : [];
  const review = pullRequestReview ? board.phases[pullRequestReview] : undefined;
  const sendBack =
    review?.kind === 'working'
      ? review.outcomes?.find(({ to }) => {
          const target = board.phases[to];
          return target !== undefined && authors(to, target) !== false;
        })?.to
      : undefined;
  const loop = Object.freeze({
    initialPhase: board.initialPhase,
    ...(pullRequestReview ? { pullRequestReview } : {}),
    ...(authorPhases.length ? { authorPhases: Object.freeze(authorPhases) } : {}),
    ...(sendBack ? { sendBack } : {}),
  });
  loops.set(board, loop);
  return loop;
}

/** Card metadata naming the session context of the run that pushed or opened the card's change request. */
export const CHANGE_REQUEST_AUTHOR_METADATA_KEY = 'changeRequestAuthorContext';

/**
 * The session context that authored the card's change request and receives its feedback: the one
 * recorded when a run pushed or opened it, else the context of the card's most recently visited
 * phase outside review that holds a session, else any session it holds outside review, else the
 * runner context of the phase pull requests open from.
 */
export function changeRequestAuthorContext(
  board: InstalledBoard | undefined,
  card: Pick<Card, 'metadata' | 'sessions' | 'stages' | 'stageHistory'>,
): string | undefined {
  const recorded = card.metadata?.[CHANGE_REQUEST_AUTHOR_METADATA_KEY];
  if (typeof recorded === 'string' && recorded) return recorded;
  const held = (context: string | undefined) =>
    context !== undefined && context !== REVIEW_CONTEXT && card.sessions[context] !== undefined;
  for (const stage of [...card.stages, ...card.stageHistory.map(entry => entry.stage).reverse()]) {
    const phase = board?.phases[stage];
    const context = phase?.kind === 'working' ? phase.runner.context : undefined;
    if (held(context)) return context;
  }
  const session = Object.keys(card.sessions).find(held);
  if (session || !board) return session;
  // No session yet: the context of the phase pull requests open from, which a message starts; on a
  // board with self-review between them, the phase that builds the work.
  const author = boardPullRequestLoop(board).authorPhases?.[0] ?? authoringPhase(board);
  const phase = author ? board.phases[author] : undefined;
  return phase?.kind === 'working' ? phase.runner.context : undefined;
}

/** {@link FactoryRulePullRequestLoop} for spreading into an integration rule context, or `{}` for an unbound evaluation. */
export function withPullRequestLoop(
  boards: Pick<BoardRegistry, 'get'>,
  item: (Pick<Card, 'board'> & Parameters<typeof changeRequestAuthorContext>[1]) | undefined,
): { pullRequestLoop?: FactoryRulePullRequestLoop } {
  if (!item) return {};
  const board = boards.get(boardForWorkItem(item));
  if (!board) return { pullRequestLoop: Object.freeze({}) };
  const authorContext = changeRequestAuthorContext(board, item);
  const loop = boardPullRequestLoop(board);
  return { pullRequestLoop: authorContext ? Object.freeze({ ...loop, authorContext }) : loop };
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

/**
 * Whether a card in `stage` is still waiting for someone to accept it: it rests, or it is being
 * triaged. Approval labels hold only such cards.
 */
export function awaitsAcceptance(board: InstalledBoard | undefined, stage: string): boolean {
  if (!board) return false;
  return board.phaseKind(stage) === 'resting' || stage === triagePhase(board);
}

/** Whether `stage` is the phase where the board reviews pull requests. */
export function isPullRequestReviewPhase(board: InstalledBoard | undefined, stage: string | undefined): boolean {
  const phase = pullRequestReviewPhase(board);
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
  const review = pullRequestReviewPhase(board);
  if (!review) return undefined;
  const reviewName = board.phases[review]?.name ?? review;
  if (!card.hasPullRequest && toStage === review) {
    return `${reviewName} holds only cards with a pull request; this work item enters it once a pull request is attached to it.`;
  }
  if (!card.standalonePullRequest || toStage === review || !board.isWorking(toStage)) return undefined;
  const exits = [review, ...Object.keys(board.phases).filter(key => board.isTerminal(key))];
  return `A pull request card is only reviewed on the ${board.name} board; it cannot enter ${toStage}. Move it to ${exits.join(', ')}.`;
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

type OutcomeCard = Pick<Card, 'id' | 'externalSource' | 'stages' | 'sessions' | 'metadata' | 'workItem'>;

/**
 * Whether the pull request a review of this issue card covers was opened by someone other than
 * the card's sessions: it is filed on the card because it closes the issue, and nobody on the card
 * can push to its branch. A head branch the card never recorded says nothing.
 */
function reviewsSomeoneElsesPullRequest(item: OutcomeCard): boolean {
  const headBranch = reviewedChangeRequest({ ...item, source: workItemSource(item.externalSource) })?.headBranch;
  return Boolean(headBranch) && !cardOwnsBranch(item, headBranch);
}

/**
 * Whether an outcome leaves the card where it is: it names the card's own phase, or a review
 * reported it on a change request the card follows rather than works on. That is a change request's
 * own card in any review, and in the pull request review an issue card whose pull request someone
 * else opened: its author pushes the fixes, and the push is reviewed again.
 */
export function outcomeStays(board: InstalledBoard, item: OutcomeCard, outcome: { to: string }): boolean {
  const stage = item.stages.length === 1 ? item.stages[0]! : undefined;
  if (stage === undefined || outcome.to === stage) return true;
  if (!reviews(board.phases[stage])) return false;
  if (isPullRequestCard({ source: workItemSource(item.externalSource) })) return true;
  return isPullRequestReviewPhase(board, stage) && reviewsSomeoneElsesPullRequest(item);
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
 * board has a phase that takes pull requests ({@link pullRequestReviewPhase}).
 */
export function reviewsPullRequest(context: {
  readonly pullRequestLoop?: Pick<FactoryRulePullRequestLoop, 'pullRequestReview'>;
  readonly item?: SourcedItem & { readonly source: string };
}): boolean {
  return (
    context.pullRequestLoop?.pullRequestReview !== undefined &&
    context.item !== undefined &&
    hasPullRequest(context.item)
  );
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
  const role = board.contextForPhase(phase);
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
  const context = board.contextForPhase(stage);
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
    return stage === closingPhases(board).completed ? 'completed' : 'canceled';
  };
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
  if (
    !own &&
    (item.stages.length !== 1 || pullRequestReviewPhase(boards.get(boardForWorkItem(item))) !== item.stages[0])
  ) {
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
