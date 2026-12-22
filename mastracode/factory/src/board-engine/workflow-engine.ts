import { phaseMayStartRun } from '@internal/factory-contract';

import type { FactoryTransitionResult } from '@internal/factory-contract';
import { isRunFenceConflictError, runOutsideRunFenceScope } from '@mastra/core/storage';
import { boardForWorkItem } from '../boards/index.js';
import { startsInAutoPhase } from '../boards/phase-automation.js';
import { outcomeStays, pendingPhaseOutcome } from '../boards/phase-outcomes.js';
import { toBoardSource } from '../boards/project-boards.js';
import { moveCardToBoard } from '../boards/relocate.js';
import { FactoryRuleRejectedError } from '../rules/dispatch-errors.js';
import { applyPhaseOutcome } from '../rules/phase-outcome-move.js';
import { failureLabel } from '../rules/public-failure-reason.js';
import { isTerminalRunFailure, retryBackoff } from '../rules/run-retry-policy.js';
import { markRunInterrupted } from '../rules/transition-service.js';
import type { FactoryTransitionRequest } from '../rules/transition-service.js';
import type { Card, FactoryPendingStartRecord, FactoryRunBindingRecord } from '../storage/domains/work-items/base.js';
import { FIRST_RECORDS_ERA } from '../storage/domains/work-items/board-engine-era.js';
import {
  boardRunId,
  APPLIED_MOVES,
  COUNTED_FAILURES,
  COUNTED_RUN_ENDS,
  createFactoryBoardWorkflow,
  FACTORY_BOARD_WORKFLOW_ID,
} from './board-workflow.js';
import type { FactoryBoardWorkflow, FactoryCardRunRecord, FactoryCardRunState } from './board-workflow.js';
import type {
  FactoryBoardEngine,
  FactoryBoardEngineContext,
  FactoryBoardRun,
  FactoryBoardEngineFactory,
  FactoryCardPlacement,
  FactoryCardPlacementResult,
  FactoryRunEndedBinding,
  FactoryCardSeat,
  FactoryCardStop,
  FactoryStoppedBy,
  FactoryRunFailure,
  FactoryRunRetry,
  FactorySubmittedMove,
} from './engine.js';

/**
 * How long an input waits for a card's run that another process is driving. Longer than a
 * transition can take (its hooks run for up to 30s); past it, the run is restarted if no live
 * process holds its lease.
 */
const RUN_BUSY_DEADLINE_MS = 60_000;
const RUN_BUSY_MAX_WAIT_MS = 1_000;
/** A run in one of these took its last input; the card's next input starts it over. */
const ENDED_RUN_STATUSES = new Set(['success', 'failed', 'canceled', 'bailed', 'tripwire']);
/** Errors from `resume()` when another caller resumed the run first. */
const RUN_TAKEN_ERROR_IDS = new Set(['WORKFLOW_RUN_NOT_SUSPENDED', 'WORKFLOW_RESUME_ALREADY_CLAIMED']);

/** How long a person's move waits for the run it stopped to end, before it goes ahead regardless. */
const INTERRUPT_WAIT_MS = 120_000;
/** How long a card may be `running` or `probing` before the sweeper looks at it. */
const RUNNING_DEADLINE_MS = 6 * 60 * 60_000;
/**
 * How long after a failed run's retry is due the sweep looks whether it started: the dispatcher
 * claims a due run within a poll, and a host's kickoff is opened again as the failure is told.
 */
const RETRY_START_GRACE_MS = 60_000;
/** Kickoff statuses `reopenPendingStart` opens again: handed to a host, legacy `running`, or still leased. */
const REOPENABLE = new Set<FactoryPendingStartRecord['status']>(['sent', 'running', 'leased']);
/** A kickoff opened again and waiting for the dispatcher (a leased one at the failed attempt is still that attempt). */
const REOPENED: ReadonlySet<string> = new Set(['pending', 'retry']);
const PROBING_DEADLINE_MS = 30 * 60_000;
/** A phase run the dispatcher still has to start, start again, or see end. */
const UNSETTLED_DECISIONS = ['pending', 'leased', 'retry'] as const;
/**
 * How many board runs a read of every card's record (a sweep, an adoption walk) takes at a time:
 * each is under a kilobyte, and a page costs a round trip and a count.
 */
const RUNS_PAGE = 1_000;
/** What a card that needs attention tells the person looking at it. */
const NO_OUTCOME_REASON = "The agent's run ended twice without reporting how the phase ended.";
const STOPPED_REASON = 'Stopped by a person.';
/** What a card is doing while a run works its phase, which a person's Stop ends. */
const RUN_STATES = new Set<FactoryCardRunRecord['state']>(['running', 'probing', 'awaiting_approval']);
const NOT_RUN_AGAIN_REASON =
  "The agent's run ended without reporting how the phase ended, and it will not be run again.";

/** An input waiting for the card's run to apply it, and what applying it gave. */
type PendingInput =
  | {
      request: FactoryTransitionRequest;
      answer?: { result: FactoryTransitionResult } | { error: unknown };
    }
  | {
      runEnded: FactoryRunEndedBinding;
      /** A host's kickoff for the ended run, which the engine opens again for a probe. */
      kickoff?: FactoryPendingStartRecord;
      /**
       * Whether the card's phase holds an outcome for the engine to move it by, and whether the end
       * started a probe the engine opens the host's kickoff again for.
       */
      answer?: { outcome: boolean; probe?: true } | { error: unknown };
    }
  | {
      runPaused: FactoryRunEndedBinding;
      /** The board and phase the card was in when the session stopped for its answer. */
      board: string;
      phase: string;
      answer?: { paused: true } | { error: unknown };
    }
  | {
      runFailed: FactoryCardSeat;
      failure: FactoryRunFailure;
      answer?: { verdict?: FactoryRunRetry } | { error: unknown };
    }
  | {
      runStopped: FactoryCardStop;
      /** Who stopped it: for the audit trail only, never the run's record. */
      by?: FactoryStoppedBy;
      answer?: { heard: true } | { error: unknown };
    }
  | {
      runRetried: FactoryCardStop;
      answer?: { heard: true } | { error: unknown };
    }
  | {
      /** A sweep found the card's record past `deadlineAt`; the card's active seats, newest first. */
      deadline: CardAddress;
      deadlineAt: number;
      /** When the sweep found the card past its deadline. */
      sweptAt: number;
      bindings: FactoryRunBindingRecord[];
      /** The run end it told the card's run of, when the card holds an outcome to move it by. */
      answer?: DeadlineAnswer | { error: unknown };
    }
  | {
      /** A card filed under another engine, taken on in the state it is in. */
      adopt: CardAddress;
      answer?: { adopted: boolean } | { error: unknown };
    };

type CardAddress = Pick<FactoryTransitionRequest, 'orgId' | 'factoryProjectId' | 'workItemId'>;

type CardRef = Pick<FactoryTransitionRequest, 'workItemId'>;

/** The card an input is for. */
function addressOf(pending: PendingInput): CardAddress {
  return 'runEnded' in pending
    ? pending.runEnded
    : 'runPaused' in pending
      ? pending.runPaused
      : 'runFailed' in pending
        ? pending.runFailed
        : 'runStopped' in pending
          ? pending.runStopped
          : 'runRetried' in pending
            ? pending.runRetried
            : 'deadline' in pending
              ? pending.deadline
              : 'adopt' in pending
                ? pending.adopt
                : pending.request;
}

/** The record a board run's stored snapshot holds for its card. */
function recordOf(snapshot: unknown): FactoryCardRunRecord | undefined {
  let state = snapshot;
  try {
    if (typeof snapshot === 'string') state = JSON.parse(snapshot) as unknown;
  } catch {
    // A snapshot that doesn't parse holds no record; the sweep goes on with the other cards.
    return undefined;
  }
  const phase = (state as { context?: { phase?: { payload?: FactoryCardRunRecord } } } | undefined)?.context?.phase;
  return phase?.payload;
}

/** A sweep's answer: a run end to move the card by, and the run the card named when it ended. */
type DeadlineAnswer = { outcome?: FactoryRunEndedBinding; runKey?: string; attempts?: number };

/** Whether the record was made in this phase of this board. */
function sameVisit(previous: FactoryCardRunRecord, board: string, phase: string): boolean {
  return previous.phase === phase && previous.board === board;
}

/** Whether the input's answer lives only in the card's run (a failure's verdict, a retry's reset), not in a committed move. */
function holdsOnlyInRun(pending: PendingInput): boolean {
  return 'runFailed' in pending || 'runRetried' in pending;
}

/** What the record keeps whatever the card does next: the last outcome, and the inputs already heard. */
function carried(previous: FactoryCardRunRecord): Partial<FactoryCardRunRecord> {
  return {
    ...(previous.lastOutcome ? { lastOutcome: previous.lastOutcome } : {}),
    ...(previous.countedRunEnds ? { countedRunEnds: previous.countedRunEnds } : {}),
    ...(previous.appliedMoves ? { appliedMoves: previous.appliedMoves } : {}),
    ...(previous.countedFailures ? { countedFailures: previous.countedFailures } : {}),
    ...(previous.runKey !== undefined ? { runKey: previous.runKey } : {}),
  };
}

/**
 * Whether a failed attempt the record counted runs again: when the record set the card going again
 * for it, at the time it named. Read from the record, a failure told twice gets the same answer,
 * and one told after the card did anything else since gets none.
 */
function retryVerdict(record: FactoryCardRunRecord, failure: FactoryRunFailure): FactoryRunRetry {
  return record.state === 'running' && record.attempts === failure.attempt && record.retryAt !== undefined
    ? { retryAt: new Date(record.retryAt) }
    : { retry: false };
}

/** The failed attempts counted in this visit of the phase; a phase entered anew starts with none. */
function attemptsIn(previous: FactoryCardRunRecord, board: string, phase: string): Partial<FactoryCardRunRecord> {
  return sameVisit(previous, board, phase) && previous.attempts !== undefined ? { attempts: previous.attempts } : {};
}

/**
 * A board engine where each card has one `factory-board` workflow run that applies everything
 * asked of the card, one input at a time: a move request, and the end of a run of the card's
 * session. The run checks and commits each move through the transition service, so every board
 * check, hook and phase start stays as it is.
 *
 * A card's inputs wait for the one before them, so nothing a move runs may wait on another move
 * of the same card; work it starts in the background, like the phase's session, can ask freely.
 *
 * Its workflow must be registered with the host's Mastra (`MastraFactory` does this), which
 * gives the runs their storage. A card's run starts on the first input asked of it.
 */
export class WorkflowBoardEngine implements FactoryBoardEngine {
  readonly workflow: FactoryBoardWorkflow;
  /** Inputs for one card in this process wait their turn, so a resume never finds the run busy with our own. */
  readonly #queues = new Map<string, Promise<unknown>>();
  /** Moves asked in this process, keyed by the input id their resume carries. */
  readonly #pending = new Map<string, PendingInput>();
  /** Inputs that left their card needing attention, with the record they left. */
  readonly #flagged = new WeakMap<PendingInput, FactoryCardRunRecord>();
  readonly #context: FactoryBoardEngineContext;

  readonly #interruptWaitMs: number;
  readonly #deadlines: { running: number; probing: number };

  constructor(
    context: FactoryBoardEngineContext,
    options: WorkflowBoardEngineOptions & { interruptWaitMs?: number } = {},
  ) {
    this.#context = context;
    this.#interruptWaitMs = options.interruptWaitMs ?? INTERRUPT_WAIT_MS;
    this.#deadlines = {
      running: options.deadlines?.runningMs ?? RUNNING_DEADLINE_MS,
      probing: options.deadlines?.probingMs ?? PROBING_DEADLINE_MS,
    };
    this.workflow = createFactoryBoardWorkflow({
      storageVersion: context.workflowStorageVersion,
      apply: async (inputId, workItemId, state) => {
        const applied = await this.#apply(inputId, workItemId, state);
        // A record an input left as it was keeps its era: stamping it would make an earlier era's record current.
        const era = applied === state ? undefined : this.#context.era?.();
        const next = applied && { ...this.#withDeadline(state, applied), ...(era !== undefined ? { era } : {}) };
        const pending = this.#pending.get(inputId);
        if (pending && next?.state === 'needs_attention' && state.state !== 'needs_attention') {
          this.#flagged.set(pending, next);
        }
        return next;
      },
    });
  }

  /**
   * The record with its deadline: entering `running` or `probing` (a new state, or the same one in
   * a new visit of a phase) starts one, staying keeps it, and any other state has none.
   */
  #withDeadline(previous: FactoryCardRunRecord, next: FactoryCardRunRecord): FactoryCardRunRecord {
    const { deadlineAt: set, probeExtended, ...rest } = next;
    if (next.state !== 'running' && next.state !== 'probing') return rest;
    // An input that sets a deadline of its own (a sweep giving a live run more time) keeps it.
    if (set !== undefined && set !== previous.deadlineAt) return next;
    // The same state of the same run keeps its deadline; a run started again in the phase gets its own,
    // and so does a run taken on again after another engine ran the card.
    const era = this.#context.era?.();
    const stays =
      (era === undefined || (previous.era ?? FIRST_RECORDS_ERA) === era) &&
      previous.state === next.state &&
      previous.deadlineAt !== undefined &&
      previous.runKey === next.runKey &&
      next.board !== undefined &&
      next.phase !== undefined &&
      sameVisit(previous, next.board, next.phase);
    if (stays) return { ...rest, deadlineAt: previous.deadlineAt, ...(probeExtended ? { probeExtended } : {}) };
    return { ...rest, deadlineAt: Date.now() + this.#deadlines[next.state] };
  }

  async #apply(
    inputId: string,
    workItemId: string,
    state: FactoryCardRunRecord,
  ): Promise<FactoryCardRunRecord | undefined> {
    const context = this.#context;
    const pending = this.#pending.get(inputId);
    if (!pending || pending.answer) return undefined;
    if ('runEnded' in pending) {
      if (pending.runEnded.workItemId !== workItemId) return undefined;
      try {
        const next = await this.#stateAfterRunEnd(pending.runEnded, state, pending.kickoff);
        pending.answer = {
          outcome: next?.state === 'running' && next.lastOutcome !== undefined,
          ...(pending.kickoff && next?.state === 'probing' && state.state !== 'probing'
            ? { probe: true as const }
            : {}),
        };
        return next;
      } catch (error) {
        pending.answer = { error };
        return undefined;
      }
    }
    if ('runFailed' in pending) {
      if (pending.runFailed.workItemId !== workItemId) return undefined;
      try {
        const answer: { verdict?: FactoryRunRetry } = {};
        const next = await this.#stateAfterRunFailure(pending.runFailed, pending.failure, state, answer);
        pending.answer = answer;
        return next;
      } catch (error) {
        pending.answer = { error };
        return undefined;
      }
    }
    if ('deadline' in pending) {
      if (pending.deadline.workItemId !== workItemId) return undefined;
      try {
        const answer: DeadlineAnswer = {};
        const next = await this.#stateAfterDeadline(pending, answer, state);
        pending.answer = answer;
        return next;
      } catch (error) {
        pending.answer = { error };
        return undefined;
      }
    }
    if ('runStopped' in pending) {
      if (pending.runStopped.workItemId !== workItemId) return undefined;
      try {
        const next = await this.#stateAfterRunStop(pending.runStopped, state);
        pending.answer = { heard: true };
        return next;
      } catch (error) {
        pending.answer = { error };
        return undefined;
      }
    }
    if ('runRetried' in pending) {
      if (pending.runRetried.workItemId !== workItemId) return undefined;
      try {
        const next = await this.#stateAfterRunRetry(pending.runRetried, state);
        pending.answer = { heard: true };
        return next;
      } catch (error) {
        pending.answer = { error };
        return undefined;
      }
    }
    if ('adopt' in pending) {
      if (pending.adopt.workItemId !== workItemId) return undefined;
      try {
        const next = await this.#stateAfterAdopt(pending.adopt, state);
        pending.answer = { adopted: next !== undefined };
        return next;
      } catch (error) {
        pending.answer = { error };
        return undefined;
      }
    }
    if ('runPaused' in pending) {
      if (pending.runPaused.workItemId !== workItemId) return undefined;
      try {
        const next = await this.#stateAfterRunPause(pending.runPaused, pending, state);
        pending.answer = { paused: true };
        return next;
      } catch (error) {
        pending.answer = { error };
        return undefined;
      }
    }
    if (pending.request.workItemId !== workItemId) return undefined;
    try {
      const result = await context.transitionService.transition(pending.request, state);
      pending.answer = { result };
      return await this.#stateAfterMove(pending.request, result, state);
    } catch (error) {
      // A failed move is the caller's to report; the card's run keeps waiting for the next one.
      pending.answer ??= { error };
      return undefined;
    }
  }

  /** The workflows the host registers with Mastra. */
  get workflows(): Record<string, FactoryBoardWorkflow> {
    return { [FACTORY_BOARD_WORKFLOW_ID]: this.workflow };
  }

  async requestMove(asked: FactoryTransitionRequest): Promise<FactoryTransitionResult> {
    // A copy, so the mark stays on the request this engine hands the transition service.
    const request = (await this.#interrupts(asked)) ? markRunInterrupted({ ...asked }) : asked;
    const pending = { request } satisfies PendingInput as Extract<PendingInput, { request: unknown }>;
    await this.#ask(request, pending);
    if (!pending.answer) throw new Error("The card's board run did not apply the move.");
    if ('error' in pending.answer) throw pending.answer.error;
    return pending.answer.result;
  }

  /** Filing a card elsewhere runs no phase and records no transition, so it needs no run. */
  requestPlacement(placement: FactoryCardPlacement): Promise<FactoryCardPlacementResult> {
    return moveCardToBoard(placement);
  }

  /**
   * Tells the card's run that a run of its session ended. With an outcome on the card's phase, the
   * card moves by it: the move is requested through the engine Factory holds once the card's run
   * has answered, so it reaches that run as one more input (and a wrapping engine sees it). With
   * none, the card's run counts the end: the first leaves the card probing, while the phase runs
   * once more asking the agent for its outcome, and the second leaves it needing attention. The
   * dispatcher runs a probe of a run it started; a host's (`startAgain`) the engine opens its
   * kickoff again for, and an end of a host's attempt a later one took over from changes nothing.
   */
  async runEnded(binding: FactoryRunEndedBinding, engine: Pick<FactoryBoardEngine, 'requestMove'>): Promise<boolean> {
    let kickoff: FactoryPendingStartRecord | undefined;
    if (binding.startAgain) {
      kickoff = await this.#hostedKickoff(binding, binding.startAgain.attempt);
      if (!kickoff) return false;
    }
    // A host may name its run's ends its own way, or not at all; the kickoff and its attempt name
    // the end the card counts, so a report told again counts once.
    const ended = kickoff ? { ...binding, runEnd: `${kickoff.kickoffKey}:${kickoff.attempts}` } : binding;
    const pending = { runEnded: ended, ...(kickoff ? { kickoff } : {}) } satisfies PendingInput as Extract<
      PendingInput,
      { runEnded: unknown }
    >;
    await this.#ask(binding, pending);
    if (pending.answer && 'error' in pending.answer) throw pending.answer.error;
    if (kickoff && pending.answer?.probe) await this.#startAgain(kickoff, kickoff.attempts, new Date());
    if (!pending.answer?.outcome) return false;
    return applyPhaseOutcome(
      { storage: this.#context.workItems, boards: this.#context.boards, boardEngine: engine },
      binding,
    );
  }

  /**
   * Takes on a person's move that looks good from here and answers it later: the move may wait on
   * the card's run being stopped. Anything else is answered on the spot.
   */
  async submitMove(request: FactoryTransitionRequest): Promise<FactorySubmittedMove> {
    if (!(await this.#movable(request))) return { answered: await this.requestMove(request) };
    const settled = this.requestMove(request);
    // Whoever holds `settled` hears of a failure; nobody holding it must not crash the process.
    settled.catch(() => undefined);
    return { inputId: globalThis.crypto.randomUUID(), settled };
  }

  /**
   * Whether a person's move within the card's board passes the checks that need no commit: the
   * card sits in one phase at the revision the person saw, its board allows the move, and the
   * request wasn't answered before (one that was is answered the same again, and moves nothing).
   */
  async #movable(request: FactoryTransitionRequest): Promise<{ stopsRun: boolean; userId: string } | undefined> {
    if (request.actor.type !== 'human' || request.ingress.type !== 'human') return undefined;
    if (request.initialEntry || request.cause === 'run_start') return undefined;
    if (request.toBoard !== undefined && request.toBoard !== request.board) return undefined;
    const item = await this.#context.workItems.get({ orgId: request.orgId, id: request.workItemId });
    const from = item?.stages.length === 1 ? item.stages[0] : undefined;
    if (!item || !from || item.revision !== request.expectedRevision || boardForWorkItem(item) !== request.board) {
      return undefined;
    }
    const board = (await toBoardSource(this.#context.boards).load(request)).get(request.board);
    if (!board || !Object.prototype.hasOwnProperty.call(board.phases, request.stage)) return undefined;
    if (from === request.stage ? request.reenter !== true : !board.allowsTransition(from, request.stage)) {
      return undefined;
    }
    const answered = await this.#context.workItems.getTransitionResultByIngress?.(
      request.orgId,
      request.factoryProjectId,
      request.ingress.identity,
    );
    if (answered) return undefined;
    const kind = board.phaseKind(request.stage);
    // A phase that runs takes the card from the run going now; a terminal one (Cancel) ends it.
    return { stopsRun: phaseMayStartRun(kind) || kind === 'terminal', userId: request.actor.id };
  }

  /**
   * Stops the run in flight on a card a person moves into another phase that runs, and waits for it
   * to end: the person's move wins over the run, instead of being refused while the card is busy.
   * A run that hasn't ended in time keeps its record and its card, and the move is refused as
   * busy, and so is a move by a person who may not drive the run's session. A move the board
   * wouldn't take anyway (another revision, no such edge) or already answered stops nothing.
   * A move into a terminal phase (Cancel) stops the run the same way; one that can't stop it
   * still commits, as it did before, since a terminal phase starts nothing to be busy with.
   */
  async #interrupts(request: FactoryTransitionRequest): Promise<boolean> {
    const runs = this.#context.runs;
    const move = runs ? await this.#movable(request) : undefined;
    if (!runs || !move) return false;
    if (!move.stopsRun || !(await runs.inFlight(request))) return false;
    // A run another process holds, or one on a session the person may not drive, isn't stopped
    // from here, so the move is refused as busy at once instead of after the wait.
    if (!(await runs.stop(request, { userId: move.userId }))) return false;
    const deadline = Date.now() + this.#interruptWaitMs;
    for (let wait = 50; await runs.inFlight(request); wait = Math.min(wait * 2, 1_000)) {
      // Still going: the run keeps its record and its card, and the move is refused as busy.
      if (Date.now() >= deadline) return false;
      await new Promise(resolve => setTimeout(resolve, wait));
    }
    return true;
  }

  /**
   * Tells the card's run that its phase's session waits on a person's answer. The card awaits
   * approval until the next input says otherwise: the move an approval makes, or a run end.
   */
  async runPaused(binding: FactoryRunEndedBinding): Promise<void> {
    // Where the session waits, read now: by the time the card's run hears of the wait, the card
    // may have moved on to a phase the same role works, on this board or another.
    const item = await this.#context.workItems.get({ orgId: binding.orgId, id: binding.workItemId });
    const phase = item?.stages.length === 1 ? item.stages[0] : undefined;
    if (!item || !phase) return;
    const pending = { runPaused: binding, board: boardForWorkItem(item), phase } satisfies PendingInput as Extract<
      PendingInput,
      { runPaused: unknown }
    >;
    await this.#ask(binding, pending);
    if (pending.answer && 'error' in pending.answer) throw pending.answer.error;
  }

  /**
   * Tells the card's run that an attempt at running its phase failed, and answers whether the phase
   * runs again. The run counts the attempt and decides: another attempt after a backoff, or, for
   * the last attempt or a failure no attempt can fix, none, leaving the card needing attention with
   * the failure's label as the reason. Told again, it answers as it did the first time. A failure
   * that isn't the card's current run's changes nothing and gets no answer; one of a run a person
   * stopped gets no retry. A host's run that had already reported how its phase ended is settled by
   * that outcome: running the phase again would only repeat finished work.
   */
  async runFailed(seat: FactoryCardSeat, failure: FactoryRunFailure): Promise<FactoryRunRetry | undefined> {
    const { startAgain } = failure;
    let kickoff: FactoryPendingStartRecord | undefined;
    if (startAgain) {
      // A late report of an attempt a later one took over from, or of a run whose seat was given up,
      // isn't the card's run's.
      kickoff = await this.#hostedKickoff({ ...seat, id: startAgain.bindingId }, failure.attempt);
      if (!kickoff) return undefined;
      if (await this.#reportedOutcome(seat, startAgain.bindingId)) {
        await this.runEnded({ ...seat, id: startAgain.bindingId, startAgain: { attempt: failure.attempt } }, this);
        return { retry: false };
      }
    }
    const pending = {
      runFailed: seat,
      // A host may name its run's attempts its own way; the kickoff names the run the card knows.
      failure: kickoff ? { ...failure, decisionId: kickoff.kickoffKey, runKey: kickoff.kickoffKey } : failure,
    } satisfies PendingInput as Extract<PendingInput, { runFailed: unknown }>;
    await this.#ask(seat, pending);
    if (pending.answer && 'error' in pending.answer) throw pending.answer.error;
    const verdict = pending.answer?.verdict;
    if (kickoff && verdict && 'retryAt' in verdict) await this.#startAgain(kickoff, failure.attempt, verdict.retryAt);
    return verdict;
  }

  /** Whether the run on `bindingId` reported an outcome that ends the phase its card is in. */
  async #reportedOutcome(seat: FactoryCardSeat, bindingId: string): Promise<boolean> {
    const item = await this.#context.workItems.get({ orgId: seat.orgId, id: seat.workItemId });
    if (!item) return false;
    const board = (await toBoardSource(this.#context.boards).load(seat)).get(boardForWorkItem(item));
    const outcome = board && pendingPhaseOutcome(board, item, bindingId);
    return !!outcome && (outcome.exitTool !== undefined || !outcomeStays(board, item, outcome));
  }

  /**
   * The kickoff a host's run on `binding` was started by, while it is still on `attempt` and its
   * seat is still active: a later attempt, or a seat given up, makes the host's report a late one.
   */
  async #hostedKickoff(
    binding: Pick<FactoryRunEndedBinding, 'id' | 'orgId' | 'factoryProjectId' | 'workItemId'>,
    attempt: number,
  ): Promise<FactoryPendingStartRecord | undefined> {
    const [kickoff] =
      (await this.#context.workItems.listPendingStarts?.(binding.orgId, binding.factoryProjectId, {
        bindingId: binding.id,
      })) ?? [];
    if (!kickoff || kickoff.attempts !== attempt) return undefined;
    const seats = await this.#context.workItems.listRunBindings?.(
      binding.orgId,
      binding.factoryProjectId,
      binding.workItemId,
    );
    return seats?.some(seat => seat.id === binding.id && seat.status === 'active') ? kickoff : undefined;
  }

  /**
   * Opens a host's kickoff again for the attempt after `attempt`, and tells the dispatcher it has a
   * run to start. Opened only once per attempt, so a failure told again starts nothing more.
   */
  async #startAgain(kickoff: FactoryPendingStartRecord, attempt: number, availableAt: Date): Promise<boolean> {
    const reopened = await this.#context.workItems.reopenPendingStart?.({
      orgId: kickoff.orgId,
      factoryProjectId: kickoff.factoryProjectId,
      bindingId: kickoff.bindingId,
      attempt,
      availableAt,
      now: new Date(),
    });
    if (reopened) this.#context.startsQueued?.();
    return reopened !== null && reopened !== undefined;
  }

  /**
   * Tells the card's run that a person stopped its phase's run: the card stays where it is and
   * needs attention until someone starts the phase again. Who stopped it isn't the run's to keep.
   */
  async runStopped(stop: FactoryCardStop, by?: FactoryStoppedBy): Promise<void> {
    const pending = { runStopped: stop, ...(by ? { by } : {}) } satisfies PendingInput as Extract<
      PendingInput,
      { runStopped: unknown }
    >;
    await this.#ask(stop, pending);
    if (pending.answer && 'error' in pending.answer) throw pending.answer.error;
  }

  /**
   * Tells the card's run that a person retried its failed phase run: the card runs again, with the
   * attempts a first run gets.
   */
  async runRetried(retry: FactoryCardStop): Promise<void> {
    const pending = { runRetried: retry } satisfies PendingInput as Extract<PendingInput, { runRetried: unknown }>;
    await this.#ask(retry, pending);
    if (pending.answer && 'error' in pending.answer) throw pending.answer.error;
  }

  /**
   * Takes on a card filed under another engine: its run starts at the card's board and phase, in
   * the state the card is in. A run parked on a person's answer awaits approval; a phase run the
   * dispatcher holds, has queued, or retries is running (the dispatcher starts or watches it); a
   * run waiting for a person's go-ahead (proposed) awaits a Start; so does a working phase with
   * nothing found. A card whose run records it in the phase it's in, in this board engine era, is
   * left as it is, so adopting it again, from here or another process, changes nothing. A record of
   * another phase, or one written before an engine that keeps no records ran the card, may miss
   * what happened to the card since, and the card is taken on afresh. Only reads: the dispatcher
   * keeps starting and watching the card's runs.
   */
  async adopt(card: CardAddress): Promise<boolean> {
    // Read first, so a boot finding every card already held writes no run. The step checks again:
    // a move or another process may land between this read and the input.
    const [item, recorded] = await Promise.all([
      this.#context.workItems.get({ orgId: card.orgId, id: card.workItemId }),
      this.#recorded(card),
    ]);
    if (item && this.#holdsWhereItIs(item, recorded)) return false;
    const pending = { adopt: card } satisfies PendingInput as Extract<PendingInput, { adopt: unknown }>;
    await this.#ask(card, pending);
    if (pending.answer && 'error' in pending.answer) throw pending.answer.error;
    return pending.answer?.adopted ?? false;
  }

  /** Reads every card's run once; answers which cards their runs already hold where they are. */
  async holdsWhereTheyAre(): Promise<(card: Pick<Card, 'id' | 'board' | 'stages'>) => boolean> {
    const records = new Map<string, FactoryCardRunRecord>();
    if (this.workflow.mastra) {
      // In one query: each page would cost a round trip and a count of every run.
      const { runs } = await this.workflow.listWorkflowRuns({ status: 'suspended' });
      for (const run of runs) {
        const record = recordOf(run.snapshot);
        if (record && run.runId.startsWith(`${FACTORY_BOARD_WORKFLOW_ID}:`)) {
          records.set(run.runId.slice(FACTORY_BOARD_WORKFLOW_ID.length + 1), record);
        }
      }
    }
    return card => this.#holdsWhereItIs(card, records.get(card.id));
  }

  /**
   * Whether the card's run already holds it where it is: a record of its board and phase, written
   * in this board engine era. A record of an earlier era was written before an engine that keeps no
   * records ran the card, which may have moved it on, run it, or had its approval answered.
   */
  #holdsWhereItIs(item: Pick<Card, 'board' | 'stages'>, recorded: FactoryCardRunRecord | undefined): boolean {
    const phase = item.stages.length === 1 ? item.stages[0] : undefined;
    if (!phase || !recorded?.state || !sameVisit(recorded, boardForWorkItem(item), phase)) return false;
    const era = this.#context.era?.();
    return era === undefined || (recorded.era ?? FIRST_RECORDS_ERA) === era;
  }

  /** What the card's working phase run is doing, under the role and skill that run it there. */
  async #adoptedRun(
    card: CardAddress,
    role: string,
    skill: string | undefined,
    entered: number | undefined,
  ): Promise<{ state: 'running' | 'awaiting_approval' | 'awaiting_start'; runKey?: string }> {
    if (await this.#context.runs?.parked?.({ ...card, role })) return { state: 'awaiting_approval' };
    const decisions =
      (await this.#context.workItems.listDeferredDecisions?.(card.orgId, card.factoryProjectId, {
        workItemId: card.workItemId,
        statuses: [...UNSETTLED_DECISIONS, 'proposed'],
      })) ?? [];
    // A sibling phase in the same role may still have a run queued; only this phase's skill is the card's run here.
    const runs = decisions.filter(
      record =>
        record.decision.type === 'invokeSkill' && record.decision.role === role && record.decision.skillName === skill,
    );
    const going = runs.find(record => record.status !== 'proposed');
    if (going) return { state: 'running', runKey: String(going.decision.idempotencyKey) };
    // So is a phase kickoff queued, being started or waiting to start again on this role's seat, or
    // one a host took and whose run it hasn't reported ended.
    const starts = await this.#context.workItems.listPendingStarts?.(card.orgId, card.factoryProjectId, {
      statuses: ['pending', 'leased', 'retry', 'running'],
    });
    if (starts?.length) {
      const seats = await this.#context.workItems.listRunBindings?.(card.orgId, card.factoryProjectId, card.workItemId);
      const seat = seats?.find(binding => binding.status === 'active' && binding.role === role);
      // A role's seat outlives a phase: only a kickoff queued since the card entered this phase is this phase's.
      const start =
        seat &&
        starts.find(
          record =>
            record.bindingId === seat.id &&
            record.message !== null &&
            (entered === undefined || record.createdAt.getTime() >= entered),
        );
      if (start) return { state: 'running', runKey: start.kickoffKey };
    }
    // A run with no decision behind it (a person's turn with the phase's session) has no key to
    // name: until a move names one, a Stop or failure told of a run in this phase is the card's.
    if (await this.#context.runs?.inFlight(card)) return { state: 'running' };
    return { state: 'awaiting_start' };
  }

  /** The adopted card's record, from the phase it sits in; nothing for a card its run holds there. */
  async #stateAfterAdopt(card: CardAddress, previous: FactoryCardRunRecord): Promise<FactoryCardRunRecord | undefined> {
    const item = await this.#context.workItems.get({ orgId: card.orgId, id: card.workItemId });
    const phase = item?.stages.length === 1 ? item.stages[0] : undefined;
    if (!item || !phase) return undefined;
    // A record of the phase the card is in, from this era, is its run's own. Any other was left by
    // an earlier switch to this engine, and the card may have changed under another engine since.
    if (this.#holdsWhereItIs(item, previous)) return undefined;
    const board = boardForWorkItem(item);
    const definition = (await toBoardSource(this.#context.boards).load(card)).get(board);
    const kind = definition?.phaseKind(phase);
    if (!definition || !kind) return undefined;
    // The inputs a record already heard stay heard: a move repeated after the switch is still
    // recognised as applied, and a run end or failure told twice is still counted once.
    const { runKey: _replaced, ...heard } = carried(previous);
    if (kind !== 'working') return { ...heard, state: kind, phase, board, probes: 0 };
    const role = definition.contextForPhase(phase);
    const spec = definition.phases[phase];
    const skill = spec?.kind === 'working' ? spec.runner.skill : undefined;
    const entry = item.stageHistory?.findLast(visit => visit.stage === phase && visit.exitedAt === undefined);
    const entered = entry ? Date.parse(entry.enteredAt) : undefined;
    const run = role ? await this.#adoptedRun(card, role, skill, entered) : { state: 'awaiting_start' as const };
    return { ...heard, ...run, phase, board, probes: 0 };
  }

  /** What the card's run last recorded the card doing; nothing for a card no input was asked of. */
  async describe(card: CardRef): Promise<FactoryCardRunState | undefined> {
    const recorded = await this.#recorded(card);
    if (!recorded?.state) return undefined;
    const {
      countedRunEnds: _counted,
      appliedMoves: _applied,
      countedFailures: _failures,
      runKey: _run,
      board: _board,
      era: _era,
      retryAt: _retryAt,
      ...state
    } = recorded;
    return state;
  }
  /** The card's run's whole last record, internal keys included. */
  async boardRuns(workItemIds: readonly string[]): Promise<ReadonlyMap<string, FactoryBoardRun>> {
    const ids = [...new Set(workItemIds)];
    const records = await Promise.all(ids.map(workItemId => this.#recorded({ workItemId })));
    const runs = new Map<string, FactoryBoardRun>();
    ids.forEach((workItemId, index) => {
      const record = records[index];
      if (!record?.state) return;
      runs.set(workItemId, {
        state: record.state,
        ...(record.runKey !== undefined ? { runKey: record.runKey } : {}),
        ...(record.attempts !== undefined ? { attempts: record.attempts } : {}),
        ...(record.retryAt !== undefined ? { retryAt: new Date(record.retryAt) } : {}),
      });
    });
    return runs;
  }

  async #recorded(card: CardRef): Promise<FactoryCardRunRecord | undefined> {
    if (!this.workflow.mastra) return undefined;
    const run = await this.workflow.getWorkflowRunById(boardRunId(card.workItemId), { withNestedWorkflows: false });
    return (run?.steps?.phase as { payload?: FactoryCardRunRecord } | undefined)?.payload;
  }

  /**
   * What the card is doing once a move was answered, from the phase it sits in now. A working
   * phase is running when the move queued its run with a go-ahead: a person's or an agent's move,
   * a card someone already started, or a phase that starts on its own. Otherwise it waits for one.
   */
  async #stateAfterMove(
    request: FactoryTransitionRequest,
    result: FactoryTransitionResult,
    previous: FactoryCardRunRecord,
  ): Promise<FactoryCardRunRecord | undefined> {
    const item = await this.#context.workItems.get({ orgId: request.orgId, id: request.workItemId });
    const phase = item?.stages[0];
    if (!item || !phase) return undefined;
    const boards = await toBoardSource(this.#context.boards).load(request);
    const board = boardForWorkItem(item);
    const kind = boards.get(board)?.phaseKind(phase);
    if (!kind) return undefined;
    // A request made again is answered with the first one's result, run and all: nothing new
    // was committed or queued, so what the card was doing stands.
    const applied = previous.appliedMoves ?? [];
    if (result.status === 'accepted' && applied.includes(result.transitionId) && previous.state) return previous;
    const run =
      result.status === 'accepted' ? result.decisions.find(decision => decision.type === 'invokeSkill') : undefined;
    // A refused move, or one that left the card where it was, changes nothing the card was doing there.
    if (sameVisit(previous, board, phase) && previous.state && !run) return previous;
    // The outcome that ended the last phase, and the inputs already heard, outlive the move.
    const { runKey: _before, ...carriedOn } = carried(previous);
    const kept = {
      ...carriedOn,
      ...(result.status === 'accepted'
        ? { appliedMoves: [...applied, result.transitionId].slice(-APPLIED_MOVES) }
        : {}),
      // The run this visit's move queued, so a Stop of a run before it can be told apart.
      ...(run ? { runKey: run.idempotencyKey } : {}),
    };
    if (kind !== 'working') return { state: kind, phase, board, probes: 0, ...kept };
    // The dispatcher's own rule for a run that starts without a person. Whether an outside author's
    // pull request event moves the card here at all is the project's routes' call (`actor.trusted`).
    const goAhead =
      run !== undefined &&
      (request.actor.type === 'human' ||
        request.actor.type === 'agent' ||
        item.autonomyArmedAt != null ||
        startsInAutoPhase(boards, item, run));
    if (!goAhead) return { state: 'awaiting_start', phase, board, probes: 0, ...kept };
    return { state: 'running', phase, board, probes: 0, ...kept };
  }

  /**
   * What the card is doing once a run of its session ended. An end told of a phase the session's
   * role doesn't work (a chat on a resting card) changes nothing.
   */
  async #stateAfterRunEnd(
    binding: FactoryRunEndedBinding,
    previous: FactoryCardRunRecord,
    kickoff?: FactoryPendingStartRecord,
  ): Promise<FactoryCardRunRecord | undefined> {
    // A host's run, read again now that the report reached the card: a later attempt that took over
    // while it waited, or a seat given up, makes it a late report, whatever it says about the outcome.
    if (kickoff && !(await this.#hostedKickoff(binding, kickoff.attempts))) return undefined;
    const item = await this.#context.workItems.get({ orgId: binding.orgId, id: binding.workItemId });
    const phase = item?.stages.length === 1 ? item.stages[0] : undefined;
    if (!item || !phase) return undefined;
    const board = (await toBoardSource(this.#context.boards).load(binding)).get(boardForWorkItem(item));
    if (!board || board.phaseKind(phase) !== 'working') return undefined;
    // A phase the run never saw the card enter starts its count here.
    const at = { phase, board: board.id };
    const probes = sameVisit(previous, board.id, phase) ? (previous.probes ?? 0) : 0;
    const heard = previous.countedRunEnds ?? [];
    const moves = previous.appliedMoves ? { appliedMoves: previous.appliedMoves } : {};
    const counted = {
      ...moves,
      // The run working this visit stays named, so a late Stop or failure of an earlier one is told apart.
      ...(previous.runKey !== undefined && sameVisit(previous, board.id, phase) ? { runKey: previous.runKey } : {}),
      ...(previous.countedFailures ? { countedFailures: previous.countedFailures } : {}),
      ...attemptsIn(previous, board.id, phase),
      ...(binding.runEnd && !heard.includes(binding.runEnd)
        ? { countedRunEnds: [...heard, binding.runEnd].slice(-COUNTED_RUN_ENDS) }
        : previous.countedRunEnds
          ? { countedRunEnds: previous.countedRunEnds }
          : {}),
    };
    const outcome = pendingPhaseOutcome(board, item);
    if (outcome && !outcomeStays(board, item, outcome))
      return { state: 'running', ...at, probes, lastOutcome: outcome.outcome, ...counted };
    // An outcome the phase's exit tool reported that keeps the card here ended the phase all the
    // same: the card waits for what moves it on (a rule on the change request the tool opened,
    // say), not another run.
    if (outcome?.exitTool !== undefined) {
      return { state: 'awaiting_start', ...at, probes, lastOutcome: outcome.outcome, ...counted };
    }
    // Any other outcome that keeps the card in place ends the run like no outcome at all.
    // An end already counted, even on the phase the card has since left, and an end of a session
    // that doesn't work this phase, say nothing about how the phase is going.
    if (binding.runEnd !== undefined && heard.includes(binding.runEnd)) return undefined;
    if (board.contextForPhase(phase) !== binding.role) return undefined;
    const kept = previous.lastOutcome ? { lastOutcome: previous.lastOutcome } : {};
    // Nobody runs a phase again that doesn't name how it ends (a goal or an exit tool): its run
    // just ended, nothing is probed, and its next run waits for a person.
    const definition = board.phases[phase];
    if (definition?.kind !== 'working' || !(definition.runner.goal || definition.exitTool)) {
      return { state: 'awaiting_start', ...at, probes, ...kept, ...counted };
    }
    const exitTool = definition.exitTool;
    // Only a teller that decides whether the phase is run again says how it is going; an end
    // nobody follows up (a person's chat turn with the session, or an end the dispatcher lets
    // stand) stays uncounted, so the teller that does follow up is still heard.
    const runsAgain = kickoff ? true : binding.runsAgain;
    if (runsAgain === undefined) return undefined;
    // A second run is the probe. Without one, whatever the count, nothing is working the phase.
    const probed = runsAgain && probes === 0;
    const now = Date.now();
    return {
      ...at,
      probes: probes + 1,
      ...kept,
      ...counted,
      ...(probed
        ? {
            state: 'probing' as const,
            // The engine opens the host's kickoff again itself, so the sweep looks soon after, as it
            // does for a failed attempt: the probe has started by then, or opening it was lost.
            ...(kickoff
              ? {
                  runKey: kickoff.kickoffKey,
                  attempts: kickoff.attempts,
                  retryAt: now,
                  deadlineAt: now + RETRY_START_GRACE_MS,
                }
              : {}),
          }
        : {
            state: 'needs_attention' as const,
            reason: exitTool
              ? probes === 0
                ? `The agent's run ended before ${exitTool.id} ended the phase, and it will not be run again.`
                : `The agent's run ended twice before ${exitTool.id} ended the phase.`
              : probes === 0
                ? NOT_RUN_AGAIN_REASON
                : NO_OUTCOME_REASON,
          }),
    };
  }

  /**
   * What the card is doing once a run of its session stopped for a person's answer. A session that
   * doesn't work the card's phase (a chat on a resting card) changes nothing.
   */
  async #stateAfterRunPause(
    binding: FactoryRunEndedBinding,
    pausedIn: { board: string; phase: string },
    previous: FactoryCardRunRecord,
  ): Promise<FactoryCardRunRecord | undefined> {
    const item = await this.#context.workItems.get({ orgId: binding.orgId, id: binding.workItemId });
    const phase = item?.stages.length === 1 ? item.stages[0] : undefined;
    if (!item || !phase || phase !== pausedIn.phase || boardForWorkItem(item) !== pausedIn.board) return undefined;
    const board = (await toBoardSource(this.#context.boards).load(binding)).get(boardForWorkItem(item));
    if (!board || board.phaseKind(phase) !== 'working' || board.contextForPhase(phase) !== binding.role)
      return undefined;
    return {
      state: 'awaiting_approval',
      phase,
      board: board.id,
      probes: sameVisit(previous, board.id, phase) ? (previous.probes ?? 0) : 0,
      ...attemptsIn(previous, board.id, phase),
      ...carried(previous),
    };
  }

  /**
   * What the card is doing once an attempt at running its phase failed, with whether the phase runs
   * again in `answer`. A failure of a session that doesn't work the card's phase, or of a run that
   * isn't the card's, changes nothing and gets no verdict: the caller's own policy stands. One
   * already counted changes nothing and gets the verdict it got then.
   */
  async #stateAfterRunFailure(
    card: FactoryCardSeat,
    failure: FactoryRunFailure,
    previous: FactoryCardRunRecord,
    answer: { verdict?: FactoryRunRetry },
  ): Promise<FactoryCardRunRecord | undefined> {
    const item = await this.#context.workItems.get({ orgId: card.orgId, id: card.workItemId });
    const phase = item?.stages.length === 1 ? item.stages[0] : undefined;
    if (!item || !phase) return undefined;
    const board = (await toBoardSource(this.#context.boards).load(card)).get(boardForWorkItem(item));
    if (!board || board.phaseKind(phase) !== 'working' || board.contextForPhase(phase) !== card.role) return undefined;
    // A host's attempt a dispatcher took over from while its report waited for the card, or one
    // whose seat was given up meanwhile, is not the run's last word: the kickoff, read again now, is.
    if (
      failure.startAgain &&
      !(await this.#hostedKickoff({ ...card, id: failure.startAgain.bindingId }, failure.attempt))
    ) {
      return undefined;
    }
    // A dispatcher's attempt another worker claimed again while the report waited for the card (its
    // lease ran out) is not the run's last word either: the claim counted a new attempt on the row.
    if (!failure.startAgain) {
      const row = await this.#context.workItems.getDeferredDecision?.(
        card.orgId,
        card.factoryProjectId,
        failure.decisionId,
      );
      if (row && row.attempts > failure.attempt) return undefined;
      // So is a kickoff's (the dispatcher names its kickoff key as the decision).
      const kickoff = row
        ? undefined
        : (
            await this.#context.workItems.listPendingStarts?.(card.orgId, card.factoryProjectId, {
              kickoffKey: failure.decisionId,
            })
          )?.[0];
      if (kickoff && kickoff.attempts > failure.attempt) return undefined;
    }
    // Told late, a failure of a run before the card's current one (an earlier phase's, or the one
    // before a restart) is not this run's.
    if (previous.runKey !== undefined && failure.runKey !== previous.runKey) return undefined;
    if (sameVisit(previous, board.id, phase)) {
      // A move into this phase that queued no run named none: with no run going, there is none to fail.
      if (previous.runKey === undefined && !RUN_STATES.has(previous.state)) return undefined;
      // An earlier attempt told after a later one: the later one already said where the run stands.
      if (failure.attempt < (previous.attempts ?? 0)) return undefined;
      // A card that already needs attention (stopped, say) is not set going by a retry it won't get.
      if (previous.state === 'needs_attention' && !failure.terminal) {
        answer.verdict = { retry: false };
        return undefined;
      }
    }
    const key = `${failure.decisionId}:${failure.attempt}`;
    const heard = previous.countedFailures ?? [];
    if (heard.includes(key)) {
      answer.verdict = retryVerdict(previous, failure);
      return undefined;
    }
    const retryAt = isTerminalRunFailure(failure) ? undefined : retryBackoff(new Date(), failure.attempt);
    answer.verdict = retryAt ? { retryAt } : { retry: false };
    return {
      phase,
      board: board.id,
      probes: sameVisit(previous, board.id, phase) ? (previous.probes ?? 0) : 0,
      ...carried(previous),
      countedFailures: [...heard, key].slice(-COUNTED_FAILURES),
      attempts: failure.attempt,
      // Not the last attempt: the phase runs again once the backoff is over.
      ...(retryAt
        ? {
            state: 'running' as const,
            retryAt: retryAt.getTime(),
            // The engine opens a host's kickoff again itself, so the sweep looks soon after: the next
            // attempt has started by then, or opening it was lost. A queue row the dispatcher holds
            // starts its own retry, and the run keeps its deadline.
            ...(failure.startAgain ? { deadlineAt: retryAt.getTime() + RETRY_START_GRACE_MS } : {}),
          }
        : { state: 'needs_attention' as const, failure: failure.code, reason: failureLabel(failure.code) }),
    };
  }

  /**
   * What the card is doing once a person stopped its phase's run. A stop of a session that doesn't
   * work the card's phase, or with no run working it (nothing started, or already flagged), changes
   * nothing.
   */
  async #stateAfterRunStop(
    seat: FactoryCardStop,
    previous: FactoryCardRunRecord,
  ): Promise<FactoryCardRunRecord | undefined> {
    // Told late, a Stop of the run before a person started the card again is not this run's.
    if (previous.runKey !== undefined && seat.runKey !== previous.runKey) return undefined;
    const item = await this.#context.workItems.get({ orgId: seat.orgId, id: seat.workItemId });
    const phase = item?.stages.length === 1 ? item.stages[0] : undefined;
    if (!item || !phase || !RUN_STATES.has(previous.state)) return undefined;
    const board = (await toBoardSource(this.#context.boards).load(seat)).get(boardForWorkItem(item));
    if (!board || !sameVisit(previous, board.id, phase) || board.contextForPhase(phase) !== seat.role) return undefined;
    return {
      state: 'needs_attention',
      phase,
      board: board.id,
      probes: previous.probes ?? 0,
      ...attemptsIn(previous, board.id, phase),
      ...carried(previous),
      reason: STOPPED_REASON,
    };
  }

  /**
   * What the card is doing once a person retried its phase's failed run: running again, its attempts
   * and probes counted afresh. A retry of another run than the card's, or of a card that doesn't need
   * attention in the phase the run works, changes nothing.
   */
  async #stateAfterRunRetry(
    retry: FactoryCardStop,
    previous: FactoryCardRunRecord,
  ): Promise<FactoryCardRunRecord | undefined> {
    if (previous.state !== 'needs_attention') return undefined;
    if (previous.runKey !== undefined && retry.runKey !== previous.runKey) return undefined;
    const item = await this.#context.workItems.get({ orgId: retry.orgId, id: retry.workItemId });
    const phase = item?.stages.length === 1 ? item.stages[0] : undefined;
    if (!item || !phase) return undefined;
    const board = (await toBoardSource(this.#context.boards).load(retry)).get(boardForWorkItem(item));
    if (!board || !sameVisit(previous, board.id, phase) || board.contextForPhase(phase) !== retry.role)
      return undefined;
    return {
      state: 'running',
      phase,
      board: board.id,
      probes: 0,
      // The attempts of the run before the retry are its own: the retried run counts from its first.
      ...carried({ ...previous, countedFailures: undefined }),
      runKey: retry.runKey,
    };
  }

  /**
   * Ends the run of a card that was deleted. Inputs asked before the delete are answered first
   * (the card is gone, so they move nothing); an input asked after it would start a run that finds
   * no card.
   */
  async cardDeleted(card: CardRef): Promise<void> {
    if (!this.workflow.mastra) return;
    await this.#queued(card, () => this.workflow.deleteWorkflowRunById(boardRunId(card.workItemId)));
  }

  async #ask(card: CardRef, pending: PendingInput): Promise<void> {
    const inputId = crypto.randomUUID();
    this.#pending.set(inputId, pending);
    try {
      await this.#queued(card, () => this.#resume(card, inputId, pending));
    } finally {
      this.#pending.delete(inputId);
    }
    const flagged = this.#flagged.get(pending);
    if (flagged) await this.#auditNeedsAttention(inputId, pending, flagged);
  }

  /** Records on the card's audit trail that it came to need attention, and why: once per entry. */
  async #auditNeedsAttention(inputId: string, pending: PendingInput, record: FactoryCardRunRecord): Promise<void> {
    const audit = this.#context.audit;
    if (!audit) return;
    const card = addressOf(pending);
    const by = 'runStopped' in pending ? pending.by : undefined;
    // The card's title only names it on the trail: without it the entry is still recorded, by id.
    const item = await this.#context.workItems.get({ orgId: card.orgId, id: card.workItemId }).catch(() => null);
    try {
      await audit.record({
        orgId: card.orgId,
        factoryProjectId: card.factoryProjectId,
        ...(by
          ? {
              actorId: by.userId,
              actorType: 'human' as const,
              ...(by.actorProfile ? { actorProfile: by.actorProfile } : {}),
              ...(by.context ? { context: by.context } : {}),
            }
          : { actorId: 'factory', actorType: 'system' as const }),
        action: 'factory.work_item.needs_attention',
        // The input that flagged the card. One entry per time the card comes to need attention is
        // kept by the run itself: an input that finds it already flagged flags nothing.
        idempotencyKey: `factory-needs-attention:${card.workItemId}:${inputId}`,
        targets: [{ type: 'work_item', id: card.workItemId, ...(item ? { name: item.title } : {}) }],
        metadata: {
          ...(record.phase ? { phase: record.phase } : {}),
          ...(record.reason ? { reason: record.reason } : {}),
          ...(record.failure ? { failure: record.failure } : {}),
          probes: record.probes,
          ...(record.attempts !== undefined ? { attempts: record.attempts } : {}),
        },
      });
    } catch (error) {
      console.warn('[Factory] Could not record that a card needs attention', {
        workItemId: card.workItemId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  #queued(card: CardRef, work: () => Promise<void>): Promise<void> {
    const previous = this.#queues.get(card.workItemId) ?? Promise.resolve();
    // A run end can be told from work a step of this same run started (the phase's session), which
    // still carries the claim that step held. The input is new work on the run: it claims it afresh.
    const next = previous.catch(() => undefined).then(() => runOutsideRunFenceScope(work));
    this.#queues.set(card.workItemId, next);
    void next
      .catch(() => undefined)
      .finally(() => {
        if (this.#queues.get(card.workItemId) === next) this.#queues.delete(card.workItemId);
      });
    return next;
  }

  /**
   * Looks at every card whose run is past its deadline, as told by `now`: a card still `running`
   * or `probing` whose run's end nobody heard (its process died with the run's watch) is told of
   * that end, so it moves by the outcome its agent reported or, with none, is flagged; a run still
   * going past it with no decision left for the dispatcher is stopped, which flags the card. Each card's run checks the deadline it was
   * asked about is still its own, so a sweep in every process acts on one expiry once.
   *
   * Moves go through `engine`, the engine Factory holds, as a run end's move does.
   */
  async sweep(now: number, engine: Pick<FactoryBoardEngine, 'requestMove'> = this): Promise<void> {
    const listBindings = this.#context.workItems.listActiveRunBindings?.bind(this.#context.workItems);
    if (!this.workflow.mastra || !this.#context.runs || !listBindings) return;
    const due = new Map<string, number>();
    for (let page = 0; ; page++) {
      const { runs } = await this.workflow.listWorkflowRuns({ status: 'suspended', perPage: RUNS_PAGE, page });
      for (const run of runs) {
        const record = recordOf(run.snapshot);
        const pastDue =
          (record?.state === 'running' || record?.state === 'probing') &&
          record.deadlineAt !== undefined &&
          record.deadlineAt <= now;
        if (pastDue && run.runId.startsWith(`${FACTORY_BOARD_WORKFLOW_ID}:`)) {
          due.set(run.runId.slice(FACTORY_BOARD_WORKFLOW_ID.length + 1), record.deadlineAt!);
        }
      }
      if (runs.length < RUNS_PAGE) break;
    }
    if (due.size === 0) return;
    const seats = (await listBindings())
      .filter(binding => due.has(binding.workItemId))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id));
    for (const [workItemId, deadlineAt] of due) {
      const bindings = seats.filter(binding => binding.workItemId === workItemId);
      // A card no session is bound to has no run to look for, and its record names no organization.
      if (!bindings[0]) continue;
      const { orgId, factoryProjectId } = bindings[0];
      const pending: Extract<PendingInput, { deadline: unknown }> = {
        deadline: { orgId, factoryProjectId, workItemId },
        deadlineAt,
        sweptAt: now,
        bindings,
      };
      try {
        await this.#ask(pending.deadline, pending);
        const { answer } = pending;
        if (answer && 'error' in answer) throw answer.error;
        if (answer?.outcome) await this.#moveByOutcome(answer.outcome, answer, engine);
      } catch (error) {
        // One card's trouble doesn't keep the sweep from the others; the next sweep asks again.
        console.warn(`[factory] sweeping card ${workItemId} past its deadline failed`, error);
      }
    }
  }

  /**
   * Moves a card a sweep found past its deadline by the outcome its agent reported. Nothing asks
   * that run's outcome again, and a sweep starts no run, so a board rule's refusal is the card's
   * last failure: it is flagged with it, and no later sweep finds the card past its deadline.
   */
  async #moveByOutcome(
    ended: FactoryRunEndedBinding,
    run: Omit<DeadlineAnswer, 'outcome'>,
    engine: Pick<FactoryBoardEngine, 'requestMove'>,
  ): Promise<void> {
    try {
      await applyPhaseOutcome(
        { storage: this.#context.workItems, boards: this.#context.boards, boardEngine: engine },
        ended,
      );
    } catch (error) {
      // A card that kept changing under the move is tried again by a later sweep: its deadline stays.
      if (!(error instanceof FactoryRuleRejectedError) || !error.settled) throw error;
      const { orgId, factoryProjectId, workItemId, role } = ended;
      await this.runFailed(
        { orgId, factoryProjectId, workItemId, role },
        // The refusal is the last failure of the run the card names, after the attempts it counted.
        {
          code: error.code,
          attempt: Math.max(run.attempts ?? 0, 1),
          terminal: true,
          decisionId: ended.runEnd!,
          runKey: run.runKey ?? ended.runEnd!,
        },
      );
    }
  }

  /**
   * What a card past its deadline is doing: nothing changes unless the deadline is still the one
   * the card's record holds. A run the dispatcher still has a decision for is left to it and looked
   * at again later. Otherwise a run still going is stopped and the card flagged as overdue, or, when
   * the run is another process's to stop, looked at again later; a run that ended unseen is told as
   * a run end that won't run again, so the card moves by its reported outcome or is flagged.
   */
  async #stateAfterDeadline(
    pending: Extract<PendingInput, { deadline: unknown }>,
    answer: DeadlineAnswer,
    previous: FactoryCardRunRecord,
  ): Promise<FactoryCardRunRecord | undefined> {
    const card = pending.deadline;
    const runs = this.#context.runs;
    if (previous.deadlineAt !== pending.deadlineAt || !RUN_STATES.has(previous.state) || !runs) return undefined;
    // A card the sweep can't settle now is looked at again later, not on every sweep.
    const later = { ...previous, deadlineAt: Date.now() + this.#deadlines.probing };
    if (!previous.phase || !previous.board) return later;
    const board = (await toBoardSource(this.#context.boards).load(card)).get(previous.board);
    const role = board?.contextForPhase(previous.phase);
    const binding = pending.bindings.find(seat => seat.role === role);
    if (!binding) return later;
    // A card placed elsewhere since its record was written is no longer where its run worked.
    const item = await this.#context.workItems.get({ orgId: card.orgId, id: card.workItemId });
    if (item?.stages.length !== 1 || item.stages[0] !== previous.phase || boardForWorkItem(item) !== previous.board) {
      return later;
    }
    const inFlight = await runs.inFlight(card);
    const decisions = await this.#context.workItems.listDeferredDecisions?.(card.orgId, card.factoryProjectId, {
      workItemId: card.workItemId,
      statuses: UNSETTLED_DECISIONS,
    });
    const queuedRun = decisions?.some(record => record.decision.type === 'invokeSkill') ?? false;
    const now = pending.sweptAt;
    const starts = await this.#context.workItems.listPendingStarts?.(card.orgId, card.factoryProjectId, {
      bindingId: binding.id,
    });
    // A kickoff queued to start again, or being started again.
    const open =
      starts?.some(
        start =>
          start.status === 'retry' ||
          (start.status === 'leased' && start.attempts > 1 && (start.leaseExpiresAt?.getTime() ?? 0) > now),
      ) ?? false;
    // A deadline the engine set to see a host's kickoff it opened again start (see `#stateAfterRunFailure`).
    if (previous.retryAt !== undefined && previous.deadlineAt === previous.retryAt + RETRY_START_GRACE_MS) {
      const { retryAt: _due, ...rest } = previous;
      const attempts = previous.attempts ?? 0;
      // Only the failed run's own kickoff tells whether it was opened again: another session or
      // decision on the card is another run.
      const kickoff = starts?.find(start => start.kickoffKey === previous.runKey);
      if (kickoff && (kickoff.attempts > attempts || REOPENED.has(kickoff.status))) {
        // Its next attempt started, or is the dispatcher's to start: it gets a run's time.
        return { ...rest, deadlineAt: now + this.#deadlines.running };
      }
      // Not opened again: the host's failure report was heard, but opening its kickoff was lost.
      if (kickoff && (await this.#startAgain(kickoff, attempts, new Date(now)))) {
        return { ...previous, retryAt: now, deadlineAt: now + RETRY_START_GRACE_MS };
      }
      // Opening it failed too (a write that didn't land, or a race on the row): the repair stays due,
      // rather than counting an end of a run that never started. A kickoff nobody can open again
      // (stopped, failed) falls through.
      if (kickoff && REOPENABLE.has(kickoff.status)) {
        return { ...previous, retryAt: now, deadlineAt: now + RETRY_START_GRACE_MS };
      }
    }
    // A probe is the phase run once more, and gets as long as any run of the phase, once. Looked at
    // after the repair above: extending first would hide a lost reopen behind another session's run.
    if (inFlight && previous.state === 'probing' && !previous.probeExtended)
      return { ...previous, probeExtended: true, deadlineAt: Date.now() + this.#deadlines.running };
    // A run the dispatcher still holds a decision for is its to start, watch, retry or give up: one
    // that started late is still within its own watch, and one whose watch died is taken over. So is
    // a kickoff queued to start again or being started again.
    if (queuedRun || open) return later;
    if (inFlight) {
      const { deadlineAt: _expired, ...kept } = previous;
      if (await runs.stop(card)) {
        return { ...kept, state: 'needs_attention', failure: 'run_overdue', reason: failureLabel('run_overdue') };
      }
      // Its process's own watch gives the run up; look again once that had time to land.
      return later;
    }
    const ended: FactoryRunEndedBinding = {
      id: binding.id,
      role: binding.role,
      orgId: binding.orgId,
      factoryProjectId: binding.factoryProjectId,
      workItemId: binding.workItemId,
      // One name per expiry, so a run end told for it again counts nothing.
      runEnd: `deadline:${pending.deadlineAt}`,
      // Nothing is queued to run the phase again, and a sweep starts no run.
      runsAgain: false,
    };
    const next = await this.#stateAfterRunEnd(ended, previous);
    if (next?.state === 'running' && next.lastOutcome !== undefined) {
      answer.outcome = ended;
      if (previous.runKey !== undefined) answer.runKey = previous.runKey;
      if (previous.attempts !== undefined) answer.attempts = previous.attempts;
      // Still past due until the move commits: one that keeps racing edits is tried by the next sweep.
      return { ...next, deadlineAt: pending.deadlineAt + 1 };
    }
    return next ?? later;
  }

  /**
   * Answers an input for a card that no longer exists, so no run is started to wait on it forever:
   * the card's session can end a run after the card was deleted.
   */
  async #answeredWithoutCard(pending: PendingInput): Promise<boolean> {
    const asked = addressOf(pending);
    if (await this.#context.workItems.get({ orgId: asked.orgId, id: asked.workItemId })) return false;
    if ('runEnded' in pending) pending.answer = { outcome: false };
    else if ('runPaused' in pending) pending.answer = { paused: true };
    else if ('runFailed' in pending || 'runStopped' in pending || 'runRetried' in pending)
      pending.answer = { heard: true };
    else if ('deadline' in pending) pending.answer = {};
    else if ('adopt' in pending) pending.answer = { adopted: false };
    else pending.answer = { result: await this.#context.transitionService.transition(pending.request) };
    return true;
  }

  async #resume(card: CardRef, inputId: string, pending: PendingInput): Promise<void> {
    if (!this.workflow.mastra) {
      throw new Error('The board workflow is not registered with Mastra, so cards have no runs to move them.');
    }
    const runId = boardRunId(card.workItemId);
    const deadline = Date.now() + RUN_BUSY_DEADLINE_MS;
    for (let wait = 50; ; wait = Math.min(wait * 2, RUN_BUSY_MAX_WAIT_MS)) {
      const stored = await this.workflow.getWorkflowRunById(runId, { withNestedWorkflows: false });
      if (!stored || ENDED_RUN_STATUSES.has(stored.status)) {
        // An ended run keeps nothing the card needs; its next input runs a new one under the same id.
        if (stored) await this.workflow.deleteWorkflowRunById(runId);
        if (await this.#answeredWithoutCard(pending)) return;
        await this.#start(runId);
        continue;
      }
      if (stored.status === 'suspended') {
        const run = await this.workflow.createRun({ runId });
        try {
          const result = await run.resume({ step: 'phase', resumeData: { inputId } });
          // A flag the run didn't keep is no entry on the card's trail: the input that flags it next is.
          if (result.status !== 'suspended') this.#flagged.delete(pending);
          // Once a move was applied its answer stands, however the run fared after it. A failure's
          // verdict or a retry's reset stands once the run saved it, waiting for its next input.
          if (pending.answer && (result.status === 'suspended' || !holdsOnlyInRun(pending))) return;
          // Not saved (the run was canceled after applying it, say): applied again to the run as it is now.
          if (pending.answer) delete pending.answer;
          if (result.status === 'suspended') throw new Error("The card's board run did not apply its input.");
          // The run this process held ended without taking the input (another process may have
          // replaced it since); read what the card's run is now.
        } catch (error) {
          this.#flagged.delete(pending);
          if (pending.answer) {
            // Applied, then the run could not be saved: another process replaced it meanwhile. A
            // move committed through the transition service, so its answer stands. A failure's
            // verdict or a retry's reset lives only in the run, so it isn't answered until a saved
            // run holds it: applied again to the run as it is now, it counts once.
            if (!holdsOnlyInRun(pending)) return;
            delete pending.answer;
            if (isRunFenceConflictError(error)) continue;
            throw error;
          }
          // Another caller resumed the run first; wait for it to suspend again.
          if (!RUN_TAKEN_ERROR_IDS.has((error as { id?: unknown } | null)?.id as string)) throw error;
        }
      } else if (Date.now() >= deadline) {
        // A run still busy this long lost its process; restart() refuses while a live process holds its lease.
        await (await this.workflow.createRun({ runId })).restart().catch((error: unknown) => {
          if ((error as { id?: unknown } | null)?.id !== 'WORKFLOW_RESTART_RUN_OWNED') throw error;
        });
      }
      if (Date.now() >= deadline + RUN_BUSY_DEADLINE_MS)
        throw new Error("The card's board run stayed busy; try again.");
      await new Promise(resolve => setTimeout(resolve, wait));
    }
  }

  /** Starts the card's run, which waits for its first input; a start another process won is left to it. */
  async #start(runId: string): Promise<void> {
    const run = await this.workflow.createRun({ runId });
    try {
      const result = await run.start({ inputData: {} });
      if (result.status !== 'suspended') {
        throw new Error(`The card's board run ended ${result.status} instead of waiting for its first input.`);
      }
    } catch (error) {
      if (!isRunFenceConflictError(error)) throw error;
    }
  }
}

export interface WorkflowBoardEngineOptions {
  /** How long a card may stay `running` (default 6 h) or `probing` (default 30 min) before a sweep looks at it. */
  deadlines?: { runningMs?: number; probingMs?: number };
}

/**
 * The workflow engine. `createWorkflowBoardEngine` is a factory itself; call it with options
 * (`createWorkflowBoardEngine({ deadlines })`) to get one that uses them.
 */
export function createWorkflowBoardEngine(context: FactoryBoardEngineContext): WorkflowBoardEngine;
export function createWorkflowBoardEngine(options: WorkflowBoardEngineOptions): FactoryBoardEngineFactory;
export function createWorkflowBoardEngine(
  arg: FactoryBoardEngineContext | WorkflowBoardEngineOptions,
): WorkflowBoardEngine | FactoryBoardEngineFactory {
  if ('transitionService' in arg) return new WorkflowBoardEngine(arg);
  return context => new WorkflowBoardEngine(context, arg);
}
