import {
  BUSY_CARD_MOVE_REFUSAL,
  factoryRuleSourceForWorkItem,
  phaseMayStartRun,
  workItemSource,
} from '@internal/factory-contract';
import type {
  AuditContext,
  FactoryCommitDecision,
  FactoryRuleActor,
  FactoryRuleBoard,
  FactoryRuleCausalEntry,
  FactoryRuleRejectionCode,
  FactoryRuleStage,
  FactoryStageRuleContext,
  FactoryTransitionResult,
  FactoryTransitionResultRejected,
} from '@internal/factory-contract';
import type { FactoryCardRunRecord } from '../board-engine/board-workflow.js';
import { DEFAULT_BOARD_ID, REVIEW_CONTEXT } from '../boards/index.js';
import type { BoardRegistry, InstalledBoard } from '../boards/index.js';
import { autoApprovedExitTool, exitToolSucceeded } from '../boards/phase-automation.js';
import {
  exitResultOutcome,
  OUTCOME_COUNTS_METADATA_KEY,
  reportedPhaseOutcome,
  storedOutcomeCounts,
} from '../boards/phase-outcomes.js';
import { phaseRunDecision } from '../boards/phase-runner.js';
import { toBoardSource } from '../boards/project-boards.js';
import type { ProjectBoardSource } from '../boards/project-boards.js';
import { awaitsAcceptance, boardForWorkItem, hasPullRequest, pullRequestCardRejection } from '../boards/semantics.js';
import { boardTransitionPolicyResultSchema, immutablePolicySnapshot } from '../boards/transition-policy.js';
import type { AuditActorProfileInput, AuditActorType } from '../storage/domains/audit/base.js';
import type { AuditRecorder } from '../storage/domains/audit/domain.js';
import { isFactoryPrincipalId } from '../storage/domains/projects/base.js';
import { isAgentActor, REVISION_CONFLICT_REASON } from '../storage/domains/work-items/base.js';
import type { Card, WorkItemsStorage, TransitionFamily } from '../storage/domains/work-items/base.js';
import { isRunBearingDecision } from './run-bearing.js';
import {
  MAX_FACTORY_RULE_CAUSAL_DEPTH,
  assertFactoryDecisionTarget,
  validateFactoryRuleDecision,
  validateFactoryRuleDecisions,
} from './validation.js';

const RULE_TIMEOUT_MS = 5_000;
const MAX_REJECTION_REASON = 512;
/** Longest a committed transition waits for terminal resource cleanup. Cleanup
 * reattaches remote sandboxes, so a hung provider call must not leave the
 * already-committed transition request pending; past this bound the cleanup
 * keeps running in the background as pure best-effort. */
const TERMINAL_CLEANUP_TIMEOUT_MS = 30_000;

export interface FactoryTransitionRequest {
  orgId: string;
  factoryProjectId: string;
  workItemId: string;
  /** Installed board id; the service rejects boards that are not installed. */
  board: string;
  stage: FactoryRuleStage;
  expectedRevision: number;
  activeBindingId?: string;
  actor: FactoryRuleActor;
  actorProfile?: AuditActorProfileInput;
  /** Where a browser request came from; rules and agents carry none. */
  context?: AuditContext;
  ingress: { type: 'human' | 'agent' | 'toolResult' | 'github' | 'rule'; identity: string; transitionId?: string };
  cause: string;
  causalChain?: readonly FactoryRuleCausalEntry[];
  /** Internal materialization path: start the destination phase's runner even when already at that stage. */
  initialEntry?: boolean;
  /** Starts the stage's runner again when the item already holds that stage, to restart work the entry invalidated. */
  reenter?: boolean;
  /** Internal proof that this move consumes an approved `submit_plan` result. */
  planApproved?: true;
  /** Internal: the tool whose successful result this move consumes (a tool-result rule's move). */
  completedTool?: string;
  /**
   * Internal: an intake route moves the card on a status event. A route is admin-authored, so it
   * may name any phase on the card's board regardless of the board's next phases, working ones
   * included. The phase's `autoStart` and the dispatcher's approval check decide whether its run starts.
   */
  eventRoute?: {
    routeId: string;
  };
  /**
   * Internal: intake filing moves a fresh card from the board's first phase to the phase its
   * route names. Like `eventRoute` the target is admin-authored, so the first phase's next
   * phases don't restrict it — but only while the card still sits in that first phase; every
   * other check (phase, card shape, consent) still applies.
   */
  routeFiling?: boolean;
  /**
   * Internal, with `eventRoute` only: the installed board the route moves the card to, at `stage`.
   * `board` stays the card's current board. The target board's next phases don't restrict the
   * move; its phase, card shape and policy checks still apply, and its phase's runner starts.
   */
  toBoard?: string;
}

export interface FactoryTransitionServiceOptions {
  configVersion: string;
  storage: WorkItemsStorage;
  /** A fixed registry, or the per-project boards; each transition loads its project's boards. */
  boards?: BoardRegistry | ProjectBoardSource;
  /** Every commit, accepted or rejected, lands here as `stage_moved` / `transition_rejected` under the request's actor. */
  audit?: AuditRecorder;
  timeoutMs?: number;
  /**
   * Called after a transition commits into a phase the board declares
   * terminal — the point where the item's sessions stop receiving runs, so
   * resources they hold (e.g. sandboxes) can be released for reuse. Awaited,
   * but failures are swallowed: releasing resources must never break or roll
   * back the committed transition.
   */
  onTerminalStage?: (args: {
    orgId: string;
    factoryProjectId: string;
    workItemId: string;
    stage: FactoryRuleStage;
    revision: number;
    /** The actor that committed this terminal transition. Lets cleanup leave
     * the seat that drove its own transition (an agent tool call) untouched. */
    actor: FactoryRuleActor;
  }) => Promise<void> | void;
  /**
   * Called after a transition commits a stage change, e.g. to tell the item's
   * followers. Not awaited, and failures are logged: a notification must never
   * fail or delay the committed transition.
   */
  onTransitionCommitted?: (args: {
    orgId: string;
    factoryProjectId: string;
    workItemId: string;
    fromStage: string | undefined;
    toStage: string;
    fromBoard: string;
    toBoard: string;
  }) => Promise<void> | void;
  /**
   * Called after a transition commits out of the last phase that runs in a
   * context: the new phase runs in another context (or none) and is not
   * terminal, e.g. Triage → Planning. The context's session gets no more
   * runs until the card comes back, so its sandbox can stop. Awaited under
   * the same bound as `onTerminalStage`, and failures are swallowed.
   */
  onContextLeft?: (args: {
    orgId: string;
    factoryProjectId: string;
    workItemId: string;
    /** The context the card left. */
    context: string;
    /** The context the new phase runs in, if it runs one. */
    toContext: string | undefined;
    revision: number;
    actor: FactoryRuleActor;
  }) => Promise<void> | void;
  /** Upper bound on how long a committed transition waits for
   * `onTerminalStage` or `onContextLeft` before returning (default 30s). The
   * cleanup continues in the background past the bound. */
  terminalCleanupTimeoutMs?: number;
  /**
   * Whether a run is in flight on the card's sessions. With a run queued for the card, it makes the
   * card busy, and a person's move into a phase that may start a run is refused while it is.
   * Without it only a queued run counts.
   */
  runInFlight?: (card: { orgId: string; factoryProjectId: string; workItemId: string }) => Promise<boolean>;
  /**
   * Called after a person moves a Work card from Intake or Triage into Planning or
   * Building, which approves the work. Fire-and-forget: failures are swallowed, the committed transition never
   * depends on it.
   */
  onAccepted?: (args: {
    orgId: string;
    factoryProjectId: string;
    workItemId: string;
    item: Card;
  }) => Promise<void> | void;
}

function rejection(
  transitionId: string,
  itemId: string,
  code: FactoryRuleRejectionCode,
  reason: string,
): FactoryTransitionResult {
  return { status: 'rejected', transitionId, itemId, code, reason: reason.slice(0, MAX_REJECTION_REASON) };
}

function actorId(actor: FactoryRuleActor): string {
  switch (actor.type) {
    case 'human':
    case 'system':
      return actor.id;
    case 'agent':
      return `agent:${actor.bindingId}`;
    case 'github':
      return `github:${actor.login}`;
    case 'gitlab':
      return `gitlab:${actor.username}`;
  }
}

// The dispatcher executes an agent-approved decision as a human actor so its consent carries; the trail still names the agent.
export function auditActorOf(actor: FactoryRuleActor): { actorId: string; actorType: AuditActorType } {
  const id = actorId(actor);
  switch (actor.type) {
    case 'github':
    case 'gitlab':
      return { actorId: id, actorType: 'human' };
    case 'human':
      return { actorId: id, actorType: isAgentActor(id) ? 'agent' : isFactoryPrincipalId(id) ? 'system' : 'human' };
    default:
      return { actorId: id, actorType: actor.type };
  }
}

/** The commit lost a race on the card's revision; a board policy's own `stale` is not one. */
function isRevisionConflict(result: FactoryTransitionResult): result is FactoryTransitionResultRejected {
  return result.status === 'rejected' && result.code === 'stale' && result.reason === REVISION_CONFLICT_REASON;
}

/** Tell the caller where the card is now, so a model doesn't read "stale" as "already moved". */
function staleRejection(result: FactoryTransitionResultRejected, current: Card): FactoryTransitionResult {
  const stage = currentStage(current.stages) ?? current.stages.join(', ');
  return rejection(
    result.transitionId,
    result.itemId,
    'stale',
    `The card changed (now revision ${current.revision}, in ${stage}). Retry with expectedRevision ${current.revision} if the move still applies.`,
  );
}

/**
 * Whether an agent's stale move asked for the board and phase the card is already in. Only an
 * agent's own move: rules and intake routes re-read and re-plan against the card on `stale`.
 */
function reachedTarget(request: FactoryTransitionRequest, current: Card): boolean {
  if (request.actor.type !== 'agent' || request.eventRoute || request.initialEntry || request.reenter) return false;
  if (request.toBoard !== undefined && request.toBoard !== request.board) return false;
  return boardForWorkItem(current) === request.board && currentStage(current.stages) === request.stage;
}

export function currentStage(stages: readonly string[]): FactoryRuleStage | undefined {
  return stages.length === 1 ? stages[0] : undefined;
}

interface TransitionConsentOptions {
  autonomy?: 'arm' | 'disarm';
  consentedBy?: string;
  /** A person handed the card's work to an agent (see {@link acceptsWork}): that move approves the work. */
  accepted?: boolean;
  /** Card metadata the move writes with it. */
  metadata?: Record<string, unknown>;
}

/**
 * Whether a person's move from `from` to `to` hands the card's work to an agent for the first time:
 * `to` is a working phase whose runner is no review and that no longer waits for acceptance (so not
 * triage), and `from` is a resting phase or a working phase running in another context that is no
 * review (Work: Intake into Planning or Building, Triage into Building). On a
 * cross-board move `from` is the source board's phase — a same-named destination phase is a
 * different one.
 */
function acceptsWork(board: InstalledBoard, fromBoard: InstalledBoard, from: string, to: string): boolean {
  const toContext = board.contextForPhase(to);
  if (toContext === undefined || toContext === REVIEW_CONTEXT || awaitsAcceptance(board, to)) return false;
  const fromPhase = fromBoard.phases[from];
  if (!fromPhase || fromPhase.kind === 'terminal') return false;
  if (fromPhase.kind === 'resting') return true;
  const fromContext = fromPhase.runner.context;
  return fromContext !== toContext && fromContext !== REVIEW_CONTEXT;
}

// Entering a resting lane disarms whoever rests it; only a person's move into a working lane arms.
function transitionConsent(working: boolean, humanMove: boolean): 'arm' | 'disarm' | undefined {
  if (!working) return 'disarm';
  return humanMove ? 'arm' : undefined;
}

// An event arriving as data (GitHub, sweeps) never pre-approves the runs its transition queues.
function bearsConsent(actor: FactoryRuleActor): boolean {
  return actor.type === 'human' || actor.type === 'agent';
}

// Rides the transition's own revision-checked commit, so a stale or rejected commit flips nothing.
function consentEffect(
  request: FactoryTransitionRequest,
  working: boolean,
  humanMove: boolean,
): TransitionConsentOptions {
  // A provider event (a reopen, a close) is not a person's say-so: whatever a person armed before
  // no longer stands once a route moves the card.
  if (request.eventRoute) return { autonomy: 'disarm' };
  const autonomy = transitionConsent(working, humanMove);
  return bearsConsent(request.actor) ? { autonomy, consentedBy: actorId(request.actor) } : { autonomy };
}

type RunStartDecision = Extract<FactoryCommitDecision, { type: 'invokeSkill' | 'sendMessage' }>;

function startsRun(decision: FactoryCommitDecision): decision is RunStartDecision {
  return decision.type === 'invokeSkill' || (decision.type === 'sendMessage' && decision.prepareBinding === true);
}

// Answering a recorded run start, or the role's own mid-run agent, with a run would start a second one.
// A run that starts after its own agent's move waits for that agent's run to end instead.
function runAlreadyUnderway(request: FactoryTransitionRequest, decision: RunStartDecision): boolean {
  // A run-start cause marks an agent landing the card where its run already is — on its own
  // board. A cross-board request is never that, and its destination runner still queues.
  const sameBoard = request.toBoard === undefined || request.toBoard === request.board;
  if (request.cause === 'run_start' && sameBoard) return true;
  if (decision.type === 'invokeSkill' && decision.startsAfterOwnMove === true) return false;
  return request.actor.type === 'agent' && request.actor.role === decision.role;
}

// On a board change the phase names alone can read as no move at all ("from triage to triage"),
// so the notice names both boards whenever the card crosses them.
function stageTransitionMessage(
  fromStage: FactoryRuleStage,
  toStage: FactoryRuleStage,
  boards?: { from: string; to: string },
): string {
  if (boards) {
    return `This work was moved from the ${fromStage} stage on the ${boards.from} board to the ${toStage} stage on the ${boards.to} board.`;
  }
  return `This work was moved from the ${fromStage} stage to the ${toStage} stage.`;
}

const interruptedRuns = new WeakSet<FactoryTransitionRequest>();

/**
 * Internal to Factory's board engines: marks this very request object as a person's move whose
 * card's run the engine stopped for it, so the move isn't refused because the card is busy. The
 * mark is no field of the request: nothing a caller writes on a request sets it, a copy of the
 * request doesn't carry it, and it is stored nowhere.
 */
export function markRunInterrupted(request: FactoryTransitionRequest): FactoryTransitionRequest {
  interruptedRuns.add(request);
  return request;
}

/** Whether the card holds outcome counts, or the self-review rounds counted before them. */
function countsOutcomes(metadata: Record<string, unknown> | null | undefined): boolean {
  const counts = storedOutcomeCounts(metadata);
  return (
    (counts !== undefined && Object.values(counts).some(phase => Object.keys(phase).length > 0)) ||
    typeof metadata?.selfReviewRounds === 'number'
  );
}

function isHumanTransition(request: FactoryTransitionRequest): boolean {
  return request.actor.type === 'human' && request.ingress.type === 'human';
}

function ruleFailure(error: unknown): { code: FactoryRuleRejectionCode; reason: string } {
  return {
    code: 'rule_error',
    reason: error instanceof Error ? `Factory rule failed: ${error.message}` : 'Factory rule failed.',
  };
}

async function withRuleTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('FACTORY_RULE_TIMEOUT')), timeoutMs);
  });
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** How the project's boards read a card's parent and children while its move commits. */
function cardFamily(boards: BoardRegistry, request: FactoryTransitionRequest): TransitionFamily {
  const inPhase = (card: Card) => {
    const board = boards.get(boardForWorkItem(card));
    const stage = card.stages.length === 1 ? card.stages[0] : undefined;
    return board && stage !== undefined ? { board, stage } : undefined;
  };
  return {
    finishes: boards.get(request.toBoard ?? request.board)?.isTerminal(request.stage) === true,
    isFinished: card => {
      const at = inPhase(card);
      return at?.board.isTerminal(at.stage) === true;
    },
    resumeOnChild: card => {
      const at = inPhase(card);
      const phase = at?.board.phases[at.stage];
      return at && phase?.kind === 'resting' && phase.resumeOnChild !== undefined
        ? { board: at.board.id, from: at.stage, stage: phase.resumeOnChild }
        : undefined;
    },
  };
}

export class FactoryTransitionService {
  readonly #configVersion: string;
  readonly #boards: ProjectBoardSource;
  readonly #storage: WorkItemsStorage;
  readonly #timeoutMs: number;
  readonly #onTerminalStage: FactoryTransitionServiceOptions['onTerminalStage'];
  readonly #onContextLeft: FactoryTransitionServiceOptions['onContextLeft'];
  readonly #terminalCleanupTimeoutMs: number;
  readonly #onAccepted: FactoryTransitionServiceOptions['onAccepted'];
  readonly #onTransitionCommitted: FactoryTransitionServiceOptions['onTransitionCommitted'];
  readonly #audit: AuditRecorder | undefined;
  readonly #runInFlight: FactoryTransitionServiceOptions['runInFlight'];

  constructor(options: FactoryTransitionServiceOptions) {
    this.#configVersion = options.configVersion;
    this.#boards = toBoardSource(options.boards);
    this.#storage = options.storage;
    this.#audit = options.audit;
    this.#timeoutMs = options.timeoutMs ?? RULE_TIMEOUT_MS;
    this.#onTerminalStage = options.onTerminalStage;
    this.#onContextLeft = options.onContextLeft;
    this.#onAccepted = options.onAccepted;
    this.#onTransitionCommitted = options.onTransitionCommitted;
    this.#runInFlight = options.runInFlight;
    this.#terminalCleanupTimeoutMs = options.terminalCleanupTimeoutMs ?? TERMINAL_CLEANUP_TIMEOUT_MS;
  }

  get configVersion(): string {
    return this.#configVersion;
  }

  async transition(
    request: FactoryTransitionRequest,
    runState?: Pick<FactoryCardRunRecord, 'state' | 'board' | 'phase'>,
  ): Promise<FactoryTransitionResult> {
    const replay = await this.#storage.getTransitionResultByIngress(
      request.orgId,
      request.factoryProjectId,
      request.ingress.identity,
    );
    if (replay) return replay as unknown as FactoryTransitionResult;

    const transitionId = request.ingress.transitionId ?? globalThis.crypto.randomUUID();
    const item = await this.#storage.get({ orgId: request.orgId, id: request.workItemId });
    if (!item) {
      const rejection = await this.#commitRejection(
        request,
        transitionId,
        'invalid_transition',
        'Work item not found.',
      );
      await this.#recordTransition(request, undefined, rejection);
      return rejection;
    }
    // A person naming another board moves the card there: the same cross-board commit a
    // card-move rule makes, under the caller's own name. Runs the old board queued for the
    // card are superseded inside the commit itself; what this move queues stays.
    if (isHumanTransition(request) && !request.eventRoute && request.toBoard === undefined) {
      const itemBoard = boardForWorkItem(item);
      if (request.board !== itemBoard) {
        request = { ...request, board: itemBoard, toBoard: request.board };
      }
    }
    let result = await this.#evaluateAndCommit(request, transitionId, item, { runState });
    let from = item;
    if (isRevisionConflict(result)) {
      const current = await this.#storage.get({ orgId: request.orgId, id: request.workItemId });
      if (current && reachedTarget(request, current)) {
        // Another move already took the card where this one was going (e.g. an approval
        // that waited while a later run moved it on). Retrying at the old revision would
        // only go stale again, so evaluate the move once more against the card as it is:
        // it commits as a same-phase move, or is rejected for a real reason. The card
        // never moves, so whatever consent or cleanup the earlier move applied stands.
        from = current;
        result = await this.#evaluateAndCommit(
          { ...request, expectedRevision: current.revision },
          transitionId,
          current,
          { reachedTarget: true },
        );
        if (isRevisionConflict(result)) {
          // Lost a second race: report where the card is now, not where it was.
          const latest = await this.#storage.get({ orgId: request.orgId, id: request.workItemId });
          if (latest) result = staleRejection(result, latest);
        }
      } else if (current) {
        result = staleRejection(result, current);
      }
    }
    await this.#recordTransition(request, from, result);
    this.#notifyCommitted(request, from, result);
    return result;
  }

  #notifyCommitted(request: FactoryTransitionRequest, item: Card, result: FactoryTransitionResult): void {
    const onTransitionCommitted = this.#onTransitionCommitted;
    if (!onTransitionCommitted || result.status !== 'accepted') return;
    // Board-neutral: `currentStage` only knows the built-in rule stages.
    const fromStage = item.stages.length === 1 ? item.stages[0] : undefined;
    // A board change is a stage change even under the same phase name: on another board that
    // name is a different phase, and the one the card left must end its goal.
    const movedBoards = request.toBoard !== undefined && request.toBoard !== request.board;
    if (result.stage === fromStage && !movedBoards) return;
    // Inside the chain so a synchronous throw is isolated the same way an async rejection is.
    void Promise.resolve()
      .then(() =>
        onTransitionCommitted({
          orgId: request.orgId,
          factoryProjectId: request.factoryProjectId,
          workItemId: item.id,
          fromStage,
          toStage: result.stage,
          fromBoard: request.board,
          toBoard: request.toBoard ?? request.board,
        }),
      )
      .catch(error => {
        console.warn(`[factory] stage notification failed for work item ${item.id}:`, error);
      });
  }

  /** A rejection can outlive its work item: the row still names the id the caller asked for. */
  async #recordTransition(
    request: FactoryTransitionRequest,
    item: Card | undefined,
    result: FactoryTransitionResult,
  ): Promise<void> {
    if (!this.#audit) return;
    // Board-neutral, like the stage notification: `currentStage` only knows the
    // built-in rule stages and would drop custom-board phases.
    const from = item && item.stages.length === 1 ? item.stages[0] : undefined;
    // A board-only move keeps the phase name yet moves the card: it is audited like any move.
    const movedBoards = request.toBoard !== undefined && request.toBoard !== request.board;
    if (result.status === 'accepted' && result.stage === from && !request.reenter && !movedBoards) return;
    const outcome =
      result.status === 'accepted'
        ? { action: 'factory.work_item.stage_moved' as const, to: result.stage, revision: result.revision }
        : {
            action: 'factory.work_item.transition_rejected' as const,
            to: request.stage,
            code: result.code,
            reason: result.reason,
          };
    const { action, ...detail } = outcome;
    await this.#audit
      .record({
        orgId: request.orgId,
        factoryProjectId: request.factoryProjectId,
        ...auditActorOf(request.actor),
        actorProfile: request.actorProfile,
        ...(request.context ? { context: request.context } : {}),
        action,
        idempotencyKey: result.transitionId,
        targets: [{ type: 'work_item', id: item?.id ?? request.workItemId, ...(item ? { name: item.title } : {}) }],
        metadata: {
          transitionId: result.transitionId,
          ingressType: request.ingress.type,
          cause: request.cause,
          configVersion: this.#configVersion,
          ...(from ? { from } : {}),
          ...(request.toBoard !== undefined && request.toBoard !== request.board
            ? { fromBoard: request.board, toBoard: request.toBoard }
            : {}),
          ...(request.reenter ? { reenter: true } : {}),
          ...detail,
        },
      })
      .catch(error => {
        console.warn(`[factory] audit failed for transition ${result.transitionId}:`, error);
      });
  }

  async #evaluateAndCommit(
    request: FactoryTransitionRequest,
    transitionId: string,
    item: Card,
    {
      reachedTarget = false,
      runState,
    }: { reachedTarget?: boolean; runState?: Pick<FactoryCardRunRecord, 'state' | 'board' | 'phase'> } = {},
  ): Promise<FactoryTransitionResult> {
    const boards = await this.#boards.load(request);
    if (request.causalChain && request.causalChain.length > MAX_FACTORY_RULE_CAUSAL_DEPTH) {
      return this.#commitRejection(
        request,
        transitionId,
        'causal_depth_exceeded',
        'Factory rule causal depth exceeded.',
      );
    }
    const itemSource = workItemSource(item.externalSource);
    const source = factoryRuleSourceForWorkItem(itemSource);
    const isPullRequest = source === 'pullRequest' || source === 'gitlabPullRequest';
    // Rows filed before boards were persisted belong to the default board.
    if (item.board === null && !boards.has(DEFAULT_BOARD_ID)) {
      return this.#commitRejection(
        request,
        transitionId,
        'invalid_transition',
        'This legacy work item has no assigned board. Assign an installed board and phase through the work-item PATCH endpoint before transitioning it.',
      );
    }
    const itemBoard = boardForWorkItem(item);
    if (request.board !== itemBoard) {
      return this.#commitRejection(
        request,
        transitionId,
        'invalid_transition',
        `The work item belongs to board "${itemBoard}", not "${request.board}".`,
      );
    }
    const fromBoard = boards.get(request.board);
    if (!fromBoard) {
      return this.#commitRejection(
        request,
        transitionId,
        'invalid_transition',
        `Board "${request.board}" is not installed.`,
      );
    }
    if (request.toBoard !== undefined && !request.eventRoute && !isHumanTransition(request)) {
      return this.#commitRejection(
        request,
        transitionId,
        'invalid_transition',
        'Only a card-move rule or a person can move a card to another board.',
      );
    }
    const targetBoard = request.toBoard ?? request.board;
    const board = targetBoard === request.board ? fromBoard : boards.get(targetBoard);
    if (!board) {
      return this.#commitRejection(
        request,
        transitionId,
        'invalid_transition',
        `Board "${targetBoard}" is not installed.`,
      );
    }
    const reentersHeldPhase =
      request.reenter === true &&
      request.cause === 'card_action' &&
      isHumanTransition(request) &&
      targetBoard === request.board &&
      item.stages.includes(request.stage) &&
      fromBoard.phases[request.stage]?.kind === 'working' &&
      runState?.state === 'needs_attention' &&
      runState.board === request.board &&
      runState.phase === request.stage;
    const fromStage = reentersHeldPhase ? request.stage : item.stages.length === 1 ? item.stages[0] : undefined;
    if (!fromStage || !Object.prototype.hasOwnProperty.call(fromBoard.phases, fromStage)) {
      return this.#commitRejection(
        request,
        transitionId,
        'invalid_transition',
        'The work item does not have one canonical phase on the requested board.',
      );
    }
    // The board's own reason comes first: its phase graph alone only says the move is not
    // declared, which leaves an agent moving an issue card to PR review guessing why.
    const cardShapeRejection = pullRequestCardRejection(
      board,
      {
        standalonePullRequest: isPullRequest,
        hasPullRequest: hasPullRequest({ workItem: item.workItem, source: itemSource }),
      },
      request.stage,
    );
    if (cardShapeRejection) {
      return this.#commitRejection(request, transitionId, 'invalid_transition', cardShapeRejection);
    }
    // Filing jumps the first phase's declared edges only from that phase: a card another actor
    // moved in between follows the board's graph again.
    const filesPastEdges = request.routeFiling === true && fromStage === fromBoard.initialPhase;
    if (
      !Object.prototype.hasOwnProperty.call(board.phases, request.stage) ||
      (!request.eventRoute &&
        board === fromBoard &&
        !filesPastEdges &&
        !board.allowsTransition(fromStage, request.stage))
    ) {
      if (board !== fromBoard) {
        return this.#commitRejection(
          request,
          transitionId,
          'invalid_transition',
          `The ${board.name} board has no phase ${request.stage}.`,
        );
      }
      const nextStages = [...new Set((board.transitions[fromStage] ?? []).map(transition => transition.to))];
      const nextStagesReason =
        nextStages.length > 0
          ? `Next stages declared from ${fromStage}: ${nextStages.join(', ')}.`
          : `No next stage is declared from ${fromStage}.`;
      return this.#commitRejection(
        request,
        transitionId,
        'invalid_transition',
        `The ${board.name} board does not allow moving from ${fromStage} to ${request.stage}. ${nextStagesReason}`,
      );
    }

    // A person's cross-board move takes live work, not finished cards, and lands it where work can
    // continue: a finished card stays where it finished, and finishing belongs to the card's own board.
    const crossesBoards = board !== fromBoard;
    if (crossesBoards && !request.eventRoute) {
      if (fromBoard.isTerminal(fromStage)) {
        return this.#commitRejection(
          request,
          transitionId,
          'invalid_transition',
          `The work item is finished on the ${fromBoard.name} board and stays there.`,
        );
      }
      if (board.isTerminal(request.stage)) {
        return this.#commitRejection(
          request,
          transitionId,
          'invalid_transition',
          `A card finishes on its own board; move it to a non-terminal ${board.name} phase instead.`,
        );
      }
    }

    if (
      isHumanTransition(request) &&
      !request.initialEntry &&
      !(interruptedRuns.has(request) && !crossesBoards) &&
      // Leaving the board strands whatever run is queued or underway, so every cross-board move of
      // a busy card is refused — whatever cause it names, even into a phase sharing the old one's
      // name or a phase that starts nothing itself.
      (crossesBoards ||
        (request.cause !== 'run_start' &&
          (fromStage !== request.stage || request.reenter === true) &&
          phaseMayStartRun(board.phaseKind(request.stage)))) &&
      (await this.#cardBusy(request))
    ) {
      return this.#commitRejection(request, transitionId, 'card_busy', BUSY_CARD_MOVE_REFUSAL);
    }

    // The coordinator's own self-move at run start would otherwise inject a second run's kickoff.
    // Crossing boards is always a move: a same-named phase on another board is a different phase.
    const humanMove =
      request.actor.type === 'human' && (fromStage !== request.stage || crossesBoards) && request.cause !== 'run_start';
    // The board, not the phase name, says whether a seat is engaged on either side of this move.
    const entersWorking = board.isWorking(request.stage);
    const seatRole = board.contextForPhase(request.stage);

    const contextBase = {
      tenant: { orgId: request.orgId, projectId: request.factoryProjectId },
      actor: request.actor,
      ingress: { type: request.ingress.type, id: request.ingress.identity },
      cause: request.cause,
      causalChain: request.causalChain ?? [],
      configVersion: this.#configVersion,
      item: {
        id: item.id,
        source: itemSource,
        sourceKey: item.externalSource
          ? `${item.externalSource.integrationId}:${item.externalSource.type}:${item.externalSource.externalId}`
          : null,
        parentWorkItemId: item.parentWorkItemId,
        title: item.title,
        url: item.externalSource?.url ?? null,
        stages: [...item.stages],
        workItem: item.workItem,
        acceptedAt: item.acceptedAt,
        metadata: item.metadata,
      },
      board: board.id,
      itemRevision: item.revision,
      source,
      fromStage,
      toStage: request.stage,
    } satisfies Omit<FactoryStageRuleContext, 'stage'>;

    let evaluation:
      | { outcome: 'accepted'; decisions: Record<string, unknown>[]; intents: TransitionConsentOptions }
      | { outcome: 'rejected'; code: string; reason: string };
    try {
      evaluation = await withRuleTimeout(
        (async () => {
          // Plans are approved without a person only where the card's phase auto-approves submit_plan.
          const plansAutoApproved = autoApprovedExitTool(boards, item) === 'submit_plan';
          // A phase with an exit tool holds the move its approved result reports until the tool
          // approved (for submit_plan, the plan's answer; autoApprove only decides who answers).
          // Then the agent, or the board's own rule for the tool, moves the card. Sending the card
          // back, where a refusal goes, is never held. A person can move it any time. Where the
          // tool's approval maps to no outcome, its call names the outcome or approves for the
          // agent to report one: the agent's own moves, and a tool rule's moves on a call that
          // didn't end the phase, into a working phase wait for either.
          const fromPhase = fromBoard.phases[fromStage];
          const exitTool = fromPhase?.kind === 'working' ? fromPhase.exitTool : undefined;
          if (
            (exitTool?.approved === undefined
              ? request.actor.type === 'agent' || request.cause === 'tool_result_rule'
              : exitResultOutcome(fromBoard, fromStage, 'approved')?.to === request.stage) &&
            request.actor.type !== 'human' &&
            // A start lands the card where its run already is; it is not the agent leaving a phase.
            request.cause !== 'run_start' &&
            !request.eventRoute &&
            exitTool &&
            fromStage !== request.stage &&
            entersWorking &&
            !(exitTool.id === 'submit_plan' ? request.planApproved === true : request.completedTool === exitTool.id) &&
            !exitToolSucceeded(item, fromStage, exitTool.id) &&
            reportedPhaseOutcome(item, fromStage)?.to !== request.stage
          ) {
            return {
              outcome: 'rejected' as const,
              code: 'approval_required',
              reason:
                exitTool.id === 'submit_plan'
                  ? `${fromPhase!.name} ends when submit_plan comes back with an approved plan; until then the card stays here. Call submit_plan and wait for a person to approve the plan (or for it to be approved automatically); its approval is the outcome that moves the card into ${board.phases[request.stage]?.name ?? request.stage}.`
                  : `${fromPhase!.name} ends when ${exitTool.id} succeeds; until then the card stays here. A person can also move it from the Factory board or a chat they are signed in to.`,
            };
          }
          const policy = boardTransitionPolicyResultSchema.parse(
            await board.transitionPolicy?.(
              immutablePolicySnapshot({
                ...contextBase,
                item: { ...contextBase.item, triageType: item.triageType },
                initialEntry: request.initialEntry ?? false,
                reenter: request.reenter ?? false,
                isHumanTransition: isHumanTransition(request),
                plansAutoApproved,
                planApproved: request.planApproved === true,
                requestedTriageType: undefined,
              }),
            ),
          );
          if (policy?.type === 'reject') {
            return { outcome: 'rejected' as const, code: policy.code, reason: policy.reason };
          }
          const run = phaseRunDecision(board, request.stage, contextBase, {
            initialEntry: request.initialEntry,
            reenter: request.reenter,
            boardEntry: crossesBoards,
          });
          const validated = validateFactoryRuleDecisions(run ? [run] : [], contextBase.causalChain.length).filter(
            decision => {
              assertFactoryDecisionTarget(decision, boards, board.id);
              return !(startsRun(decision) && runAlreadyUnderway(request, decision));
            },
          );
          if (humanMove) {
            const message = stageTransitionMessage(
              fromStage,
              request.stage,
              crossesBoards ? { from: fromBoard.name, to: board.name } : undefined,
            );
            const skill = validated.find(decision => decision.type === 'invokeSkill');
            if (skill) {
              skill.precedingMessage = message;
            } else {
              validated.unshift({
                type: 'sendMessage',
                idempotencyKey: `factory-stage:${transitionId}`,
                message,
                priority: 'urgent',
                idleBehavior: 'wake',
                // Parking a card says stop: no seat is right by construction, so
                // the notice goes to whichever session is live — or nobody.
                ...(entersWorking && seatRole !== undefined ? { role: seatRole, prepareBinding: true } : {}),
              });
            }
          }
          return {
            outcome: 'accepted' as const,
            intents: {
              accepted: isHumanTransition(request) && acceptsWork(board, fromBoard, fromStage, request.stage),
            },
            decisions: validateFactoryRuleDecisions(validated) as unknown as Record<string, unknown>[],
          };
        })(),
        this.#timeoutMs,
      );
    } catch (error) {
      const failed =
        error instanceof Error && error.message === 'FACTORY_RULE_TIMEOUT'
          ? { code: 'timeout' as const, reason: 'Factory rule evaluation timed out.' }
          : ruleFailure(error);
      evaluation = { outcome: 'rejected', ...failed };
    }
    return this.#commit(
      request,
      transitionId,
      evaluation,
      evaluation.outcome === 'accepted'
        ? {
            ...(reachedTarget ? {} : consentEffect(request, entersWorking, humanMove)),
            ...evaluation.intents,
            // A person's move starts the card's loops over: the outcomes counted so far no longer
            // count toward any limit a skill keeps.
            ...(humanMove && countsOutcomes(item.metadata) ? { metadata: { [OUTCOME_COUNTS_METADATA_KEY]: {} } } : {}),
          }
        : {},
      // The card stays put, so the move it lost to already released what it left.
      reachedTarget ? undefined : boards,
      fromStage,
    );
  }

  /** A run in flight on the card's sessions, or one queued for it: what the board shows as busy. */
  async #cardBusy(request: FactoryTransitionRequest): Promise<boolean> {
    const queued = await this.#storage.listDeferredDecisions(request.orgId, request.factoryProjectId, {
      statuses: ['pending', 'retry', 'leased'],
      workItemId: request.workItemId,
    });
    if (queued.some(decision => isRunBearingDecision(decision.decision))) return true;
    return (await this.#runInFlight?.(request)) ?? false;
  }

  async #commitRejection(
    request: FactoryTransitionRequest,
    transitionId: string,
    code: FactoryRuleRejectionCode,
    reason: string,
  ): Promise<FactoryTransitionResult> {
    return this.#commit(
      request,
      transitionId,
      { outcome: 'rejected', code, reason: reason.slice(0, MAX_REJECTION_REASON) },
      {},
      undefined,
    );
  }

  async #commit(
    request: FactoryTransitionRequest,
    transitionId: string,
    evaluation:
      | { outcome: 'accepted'; decisions: Record<string, unknown>[] }
      | { outcome: 'rejected'; code: string; reason: string },
    options: TransitionConsentOptions,
    // The registry the move was evaluated against; rejected moves never release resources.
    boards: BoardRegistry | undefined,
    fromStage?: string,
  ): Promise<FactoryTransitionResult> {
    const committed = await this.#storage.commitTransition({
      autonomy: options.autonomy,
      consentedBy: options.consentedBy,
      ...(options.metadata ? { metadata: options.metadata } : {}),
      orgId: request.orgId,
      factoryProjectId: request.factoryProjectId,
      workItemId: request.workItemId,
      expectedRevision: request.expectedRevision,
      activeBindingId: request.activeBindingId,
      destinationStage: request.stage,
      ...(request.toBoard !== undefined && request.toBoard !== request.board
        ? { destinationBoard: request.toBoard }
        : {}),
      actorId: actorId(request.actor),
      ingress: { identity: request.ingress.identity, transitionId },
      causalChain: [...(request.causalChain ?? [])],
      evaluation,
      ...(boards && evaluation.outcome === 'accepted' ? { family: cardFamily(boards, request) } : {}),
    });
    if (committed.status === 'missing') {
      return rejection(transitionId, request.workItemId, 'invalid_transition', 'Work item not found.');
    }
    const result = committed.result as unknown as FactoryTransitionResult;
    if (
      this.#onAccepted &&
      options.accepted &&
      committed.status === 'committed' &&
      result.status === 'accepted' &&
      committed.item
    ) {
      const item = committed.item;
      const onAccepted = this.#onAccepted;
      // Invoke inside the chain so a synchronous throw is isolated the same way an async rejection is.
      void Promise.resolve()
        .then(() =>
          onAccepted({
            orgId: request.orgId,
            factoryProjectId: request.factoryProjectId,
            workItemId: request.workItemId,
            item,
          }),
        )
        .catch(error => {
          console.warn(`[factory] acceptance hook failed for work item ${request.workItemId}:`, error);
        });
    }
    // Only an installed board's declaration releases resources; an unknown board or phase never does.
    const board = result.status === 'accepted' ? boards?.get(request.toBoard ?? request.board) : undefined;
    if (board && result.status === 'accepted') {
      const crossesBoards = request.toBoard !== undefined && request.toBoard !== request.board;
      const hooks = {
        orgId: request.orgId,
        factoryProjectId: request.factoryProjectId,
        workItemId: request.workItemId,
        revision: result.revision,
        actor: request.actor,
      };
      if (board.isTerminal(result.stage)) {
        const onTerminalStage = this.#onTerminalStage;
        if (onTerminalStage) await this.#bounded(() => onTerminalStage({ ...hooks, stage: result.stage }));
      } else if (fromStage !== undefined && this.#onContextLeft) {
        const context = boards?.get(request.board)?.contextForPhase(fromStage);
        const toContext = board.contextForPhase(result.stage);
        const onContextLeft = this.#onContextLeft;
        // Leaving the board leaves its context even under the same role name; the hook keeps a
        // session the card's new phase still holds.
        if (context !== undefined && (crossesBoards || context !== toContext)) {
          await this.#bounded(() => onContextLeft({ ...hooks, context, toContext }));
        }
      }
    }
    return result;
  }

  /** Run a resource-release hook, waiting at most the cleanup bound; it never fails the committed transition. */
  async #bounded(release: () => Promise<void> | void): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const cleanup = Promise.resolve().then(release);
      // A late rejection after the timeout wins the race must not surface
      // as an unhandled rejection.
      cleanup.catch(() => {});
      await Promise.race([
        cleanup,
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, this.#terminalCleanupTimeoutMs);
        }),
      ]);
    } catch {
      // Resource release is best-effort — never fail a committed transition.
    } finally {
      clearTimeout(timer);
    }
  }
}
