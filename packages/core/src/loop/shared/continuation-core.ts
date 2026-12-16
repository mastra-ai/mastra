import type { IterationCompleteContext, OnIterationCompleteHandler } from '../../agent/agent.types';
import type { IMastraLogger } from '../../logger';
import type { LoopOptions } from '../types';

export const CONTINUATION_STOP_CAUSES = [
  'model_finished',
  'max_steps',
  'stop_condition',
  'iteration_hook',
  'feedback_complete',
  'delegation',
] as const;
export type ContinuationStopCause = (typeof CONTINUATION_STOP_CAUSES)[number];

type StopCondition = Exclude<NonNullable<LoopOptions['stopWhen']>, readonly unknown[]>;

const stepBudgets = new WeakMap<StopCondition, number>();

/**
 * Marks a stop condition that only enforces `maxSteps`. The default engine
 * receives `maxSteps` as such a condition next to the caller's `stopWhen`, and it
 * matches on every last allowed step, so the ladder needs to tell it apart from a
 * caller's condition that matched there too.
 */
export function markStepBudgetCondition<C extends StopCondition>(condition: C, maxSteps: number): C {
  stepBudgets.set(condition, maxSteps);
  return condition;
}

/** The step limit a marked `maxSteps` condition among the run's stop conditions enforces. */
export function stepBudgetOf(stopWhen: LoopOptions['stopWhen']): number | undefined {
  const conditions: StopCondition[] = !stopWhen ? [] : Array.isArray(stopWhen) ? stopWhen : [stopWhen];
  return conditions.map(condition => stepBudgets.get(condition)).find(budget => budget !== undefined);
}

interface StopWhenEvaluation {
  matched: boolean;
  /** A caller's own condition matched, as opposed to only the marked `maxSteps` cap. */
  callerConditionMatched: boolean;
}

const POST_BUDGET_STOP_WHEN_TIMEOUT_MS = 250;

/**
 * Evaluates every stop condition once and reports which kinds matched.
 *
 * Once the step budget is spent the run stops whatever the conditions say; they
 * only decide whether the caller or the budget gets the credit. A caller's
 * condition that throws or stalls there must not fail or hang a run whose last
 * step already completed, so post-budget evaluation is bounded: any caller
 * condition that matches before the bound wins `stop_condition`, while
 * rejections and conditions still pending at the bound are logged and count as
 * unmatched (`max_steps`). A condition that throws while the run could still
 * continue fails the run immediately, as before: its answer decides whether
 * another model call happens.
 */
async function evaluateStopWhen({
  stopWhen,
  steps,
  underMaxSteps,
  logger,
}: {
  stopWhen: NonNullable<LoopOptions['stopWhen']>;
  steps: unknown[];
  underMaxSteps: boolean;
  logger?: IMastraLogger;
}): Promise<StopWhenEvaluation> {
  const conditions: StopCondition[] = Array.isArray(stopWhen) ? stopWhen : [stopWhen];
  // Cast steps to any for v5/v6 StopCondition compatibility — the step
  // shapes differ slightly (rawFinishReason, finishReason format) but are
  // compatible at runtime for stop condition evaluation.
  const stepsForConditions = steps as any;
  const budgetConditions = conditions.filter(condition => stepBudgets.has(condition));
  const callerConditions = conditions.filter(condition => !stepBudgets.has(condition));
  const budgetMatched = (
    await Promise.all(budgetConditions.map(async condition => Boolean(await condition({ steps: stepsForConditions }))))
  ).some(Boolean);
  const budgetSpent = !underMaxSteps || budgetMatched;
  if (!budgetSpent) {
    // Under budget, preserve Promise.all fail-fast semantics so a rejecting predicate
    // surfaces immediately without waiting for pending sibling predicates.
    const callerConditionMatched = (
      await Promise.all(
        callerConditions.map(async condition => Boolean(await condition({ steps: stepsForConditions }))),
      )
    ).some(Boolean);
    return { matched: callerConditionMatched, callerConditionMatched };
  }
  if (callerConditions.length === 0) {
    return { matched: budgetMatched, callerConditionMatched: false };
  }

  const safeWarn = (message: string, details?: Record<string, unknown>) => {
    try {
      logger?.warn(message, details);
    } catch {
      // A failing logger must never block terminal delivery or leak an unhandled rejection.
    }
  };

  let loggedRejection = false;
  const logPostBudgetFailure = (reason: unknown) => {
    if (loggedRejection) return;
    loggedRejection = true;
    safeWarn('A stopWhen condition failed after the step budget ran out; ignoring its result', {
      error: reason,
    });
  };

  const callerConditionMatched = await new Promise<boolean>(resolve => {
    let settled = false;
    let remaining = callerConditions.length;
    const finish = (matched: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(matched);
    };

    const timeout = setTimeout(() => {
      safeWarn('A stopWhen condition did not settle after the step budget ran out; attributing stop to maxSteps');
      finish(false);
    }, POST_BUDGET_STOP_WHEN_TIMEOUT_MS);

    for (const condition of callerConditions) {
      const evalPromise = (async () => Boolean(await condition({ steps: stepsForConditions })))();
      void evalPromise.then(
        matched => {
          remaining -= 1;
          if (matched) {
            finish(true);
          } else if (remaining === 0) {
            finish(false);
          }
        },
        reason => {
          logPostBudgetFailure(reason);
          remaining -= 1;
          if (remaining === 0) {
            finish(false);
          }
        },
      );
    }
  });

  return {
    matched: budgetMatched || callerConditionMatched,
    callerConditionMatched,
  };
}

/**
 * The cause of a matched stopWhen. Only the marked `maxSteps` cap matching means
 * the budget ran out, whether the caller set `maxSteps` or the default cap
 * applies; a caller's own condition that matched stopped the run on purpose, and
 * a larger `maxSteps` would not change that.
 */
function stopConditionCause(evaluation: StopWhenEvaluation): ContinuationStopCause {
  return evaluation.callerConditionMatched ? 'stop_condition' : 'max_steps';
}

/** Decision returned by {@link decideContinuation}, projected back onto engine state by the glue. */
export interface ContinuationDecision {
  /** Authoritative loop stop boundary; absent while continuing. Not a provider finish reason. */
  stopCause?: ContinuationStopCause;
  /** True when the loop must stop after this iteration. */
  isFinal: boolean;
  /**
   * True when the onIterationComplete hook forced another turn that the
   * engine's own step result would not have taken (continue-override or
   * feedback resurrection). Glue must set its `isContinued` flag so
   * downstream consumers (stopWhen next iteration, finish reason) agree
   * with the decision.
   */
  forceContinue: boolean;
  /**
   * Two-phase stop: `{ continue: false, feedback }` allows one more LLM turn
   * with the feedback, then stops. Glue persists this for the next predicate
   * evaluation (closure state on main, serialized IterationState on durable).
   */
  nextPendingFeedbackStop: boolean;
}

/**
 * Per-engine continuation policy. Required (no default) so every call site's
 * choice is explicit and a missed site is a compile error.
 *
 * Two ladders rather than per-behavior knobs: the four behaviors that differ
 * between the engines (hard vs soft feedback stop, stopWhen gating, the
 * feedback turn past a matched stopWhen, and the finite-maxSteps guard)
 * interact inside one decision ladder — four booleans would generate 16
 * states, of which only these 2 ever shipped. Each ladder is the contract
 * its engine shipped, verified line-for-line against the pre-extraction
 * predicates (`git show dc51cb24b3`).
 */
export type ContinuationPolicy =
  | { mode: 'durable' }
  | {
      mode: 'default';
      /**
       * True when the run has a finite maxSteps. Only the default ladder's
       * feedback force-continue consumes this (which is why it lives on the
       * policy union, not the shared deps): the shipped default contract
       * never force-continued from the feedback branch on unbounded runs — a
       * hook that always returns feedback must not spin the loop forever.
       */
      hasFiniteMaxSteps: boolean;
    };

export interface ContinuationDeps {
  /** Previous turn returned `{ continue: false, feedback }` — this turn ran with the feedback, stop now. */
  pendingFeedbackStop: boolean;
  /** The engine's own continuation flag after all in-iteration steps ran (stepResult/lastStepResult.isContinued). */
  llmWantsToContinue: boolean;
  /** Glue-computed: `iterations < maxSteps`, or `true` when the run is unbounded. */
  underMaxSteps: boolean;
  /** Accumulated steps across iterations (including the current one), passed to stopWhen. */
  steps: unknown[];
  stopWhen?: LoopOptions['stopWhen'];
  /** Read AND clear the engine's delegation-bail flag (RunScope on main, IterationState on durable). */
  consumeDelegationBail: () => boolean;
  /** A background task result was just injected — skip the hook, the loop is mid-task. */
  backgroundTaskPending?: boolean;
  onIterationComplete?: OnIterationCompleteHandler;
  /** Lazy: only invoked when the hook runs. `isFinal` is the pre-hook decision. */
  buildIterationContext: (isFinal: boolean) => IterationCompleteContext | Promise<IterationCompleteContext>;
  /** Append the hook's feedback as a synthetic assistant message the next turn will see. */
  injectFeedback: (feedback: string) => void | Promise<void>;
  logger?: IMastraLogger;
  /** Which engine's shipped continuation contract to apply. */
  policy: ContinuationPolicy;
}

/**
 * Shared dowhile-predicate decision core: given a settled iteration, decide
 * whether the loop runs another turn. Owns the two-phase
 * feedback stop, stopWhen evaluation, delegation bail, and the
 * onIterationComplete result ladder. Engine glue owns everything around it:
 * step accumulation, signal draining, message-boundary rotation, abort
 * checks, and emission.
 *
 * The mechanics are shared; the policy is per-engine, because each engine
 * shipped a different contract and each contract is grounded in that
 * engine's constraints:
 *
 * - `{ mode: 'durable' }` — the durable/evented predicate as it shipped
 *   before extraction. `pendingFeedbackStop` and delegation bail are hard
 *   stops the hook cannot override (the stop is recorded in a persisted step
 *   record before the next step is scheduled; at-least-once redelivery
 *   re-running the predicate must not reopen a settled record). stopWhen
 *   only runs while the outcome is still open (settled records must not be
 *   re-evaluated). `{ feedback, continue: false }` grants one feedback turn
 *   even past a matched stopWhen (two-phase stop).
 *
 * - `{ mode: 'default' }` — the in-process predicate as it shipped before
 *   extraction (the released contract users run against). The feedback stop
 *   is soft: `{ continue: true }` can override it — there is no persisted
 *   record and no redelivery, so the durable constraint doesn't exist here.
 *   stopWhen runs whenever the LLM wants to continue (user predicates are
 *   observable API — invocation counts and side effects are behavior).
 *   `{ feedback, continue: false }` after a matched stopWhen injects the
 *   feedback but still stops (no extra turn — an extra LLM turn would change
 *   step count, latency, and billing against the released contract). The
 *   feedback force-continue requires a finite maxSteps (runaway guard).
 *
 * Where the ladders disagree beyond the four policy behaviors above —
 * delegation bail ordering and feedback on resurrection — each ladder
 * keeps its own shipped behavior; see the inline comments for
 * the how and why of each split. Unifying them (e.g. fixing the default
 * engine's bail-flag leak or its dropped resurrection feedback) is an
 * observable behavior change to the released contract and ships separately
 * with its own product decision.
 */
export async function decideContinuation(deps: ContinuationDeps): Promise<ContinuationDecision> {
  return deps.policy.mode === 'durable'
    ? decideContinuationDurable(deps)
    : decideContinuationDefault(deps, deps.policy);
}

/**
 * The durable/evented engines' shipped predicate, unchanged by the policy
 * split — this body is the pre-extraction durable ladder byte-for-byte.
 * Hard stops, gated stopWhen, and the two-phase stop past stopWhen are all
 * consequences of persisted step records under at-least-once redelivery.
 */
async function decideContinuationDurable(deps: ContinuationDeps): Promise<ContinuationDecision> {
  let hasFinishedSteps = false;
  let stopCause: ContinuationStopCause =
    deps.llmWantsToContinue && !deps.underMaxSteps ? 'max_steps' : 'model_finished';
  // Hard-stop tracks reasons the onIterationComplete hook must NOT override.
  let hardStop = false;
  let nextPendingFeedbackStop = false;

  // Two-phase stop: the previous predicate evaluation granted one more LLM
  // turn with the hook's feedback. That turn has now completed — stop
  // unconditionally.
  if (deps.pendingFeedbackStop) {
    hasFinishedSteps = true;
    hardStop = true;
    stopCause = 'feedback_complete';
  }

  const shouldContinue = deps.llmWantsToContinue;

  // Evaluate user-supplied stopWhen predicate(s), but only while the outcome
  // is still open — a loop that is already stopping never needs them. They
  // still run on the last allowed step: the run stops there either way, but a
  // match says the caller ended it, not the step budget (#29612).
  if (shouldContinue && !hasFinishedSteps && deps.stopWhen && deps.steps.length > 0) {
    const evaluation = await evaluateStopWhen({
      stopWhen: deps.stopWhen,
      steps: deps.steps,
      underMaxSteps: deps.underMaxSteps,
      logger: deps.logger,
    });
    if (evaluation.matched) {
      hasFinishedSteps = true;
      stopCause = stopConditionCause(evaluation);
    }
  }

  // Delegation bail (ctx.bail() from a delegation hook) is a hard stop.
  // Consumed before the hook so its isFinal context reflects the bail.
  if (deps.consumeDelegationBail()) {
    if (shouldContinue && deps.underMaxSteps && !hasFinishedSteps) stopCause = 'delegation';
    hasFinishedSteps = true;
    hardStop = true;
  }

  let isFinal = !shouldContinue || !deps.underMaxSteps || hasFinishedSteps;
  let forceContinue = false;

  // The onIterationComplete hook runs for every settled iteration (not just
  // continued ones) — except while a background task result is pending, when
  // the "iteration" is a bookkeeping turn the supervisor should not see.
  if (deps.onIterationComplete && !deps.backgroundTaskPending) {
    try {
      const iterationResult = await deps.onIterationComplete(await deps.buildIterationContext(isFinal));

      if (iterationResult) {
        // Whether another turn is even possible: hard stops are
        // unconditional, budget is a ceiling, and beyond that either the
        // LLM already wanted to continue or the hook explicitly asked to.
        const canRunAnotherTurn =
          !hardStop && deps.underMaxSteps && (shouldContinue || iterationResult.continue === true);

        if (iterationResult.feedback && canRunAnotherTurn) {
          // Inject feedback as a synthetic assistant message so the LLM sees
          // it next turn (marked suppressFeedback so isTaskComplete scorers
          // skip it — glue owns that metadata).
          await deps.injectFeedback(iterationResult.feedback);

          if (iterationResult.continue === false) {
            // Two-phase stop: one more LLM turn with the feedback, then the
            // pendingFeedbackStop hard stop fires on the next evaluation.
            nextPendingFeedbackStop = true;
            isFinal = false;
          } else if (!hasFinishedSteps) {
            isFinal = false;
            forceContinue = true;
          }
        } else if (iterationResult.continue === false && !hasFinishedSteps) {
          hasFinishedSteps = true;
          isFinal = true;
          stopCause = 'iteration_hook';
        } else if (iterationResult.continue === true && !hardStop && (hasFinishedSteps || !shouldContinue)) {
          if (deps.underMaxSteps) {
            hasFinishedSteps = false;
            isFinal = false;
            forceContinue = true;
          } else {
            stopCause = 'max_steps';
          }
        }
      }
    } catch (error) {
      // Log error but don't fail the iteration — the pre-hook decision stands.
      deps.logger?.error('Error in onIterationComplete hook:', error);
    }
  }

  return { isFinal, forceContinue, nextPendingFeedbackStop, ...(isFinal ? { stopCause } : {}) };
}

/**
 * The in-process engine's shipped predicate: a port of the dowhile block the
 * extraction removed (`git show dc51cb24b3 -- packages/core/src/loop/loop-builder.ts`,
 * the removed code is the spec), verified line-for-line against the
 * merge-base predicate (`git show a436d6c5:packages/core/src/loop/workflows/agentic-loop/index.ts`).
 * The only non-merge-base element is the extraction's maxSteps hard ceiling
 * (previously maxSteps was only enforced via the default stopWhen; the
 * ceiling was added during the extraction and is kept deliberately, not
 * part of this split).
 */
async function decideContinuationDefault(
  deps: ContinuationDeps,
  policy: Extract<ContinuationPolicy, { mode: 'default' }>,
): Promise<ContinuationDecision> {
  let hasFinishedSteps = false;
  let stopCause: ContinuationStopCause =
    deps.llmWantsToContinue && !deps.underMaxSteps ? 'max_steps' : 'model_finished';
  let nextPendingFeedbackStop = false;

  // SOFT stop: the previous turn's `{ continue: false, feedback }`
  // ends the loop, but the hook's `{ continue: true }` can still resurrect
  // it below. The default engine has no persisted step record and no
  // redelivery, so durable's hard-stop constraint does not exist here; the
  // released contract let hook authors override the two-phase stop.
  if (deps.pendingFeedbackStop) {
    hasFinishedSteps = true;
    stopCause = 'feedback_complete';
  }

  const shouldContinue = deps.llmWantsToContinue;

  // stopWhen runs whenever the LLM wants to continue: no
  // underMaxSteps / !hasFinishedSteps gates. User stopWhen predicates are
  // observable API on the default engine — invocation counts and side
  // effects (logging, metrics, external calls) are behavior users shipped
  // against. Durable's gate exists only for its settled-record constraint.
  if (shouldContinue && deps.stopWhen && deps.steps.length > 0) {
    const evaluation = await evaluateStopWhen({
      stopWhen: deps.stopWhen,
      steps: deps.steps,
      underMaxSteps: deps.underMaxSteps,
      logger: deps.logger,
    });
    if (evaluation.matched) {
      // `maxSteps` (or the default cap) arrives here as a marked stop condition
      // that matches on the last allowed step, so only a caller's own match
      // counts as stopWhen there. A completed feedback turn keeps its cause: the
      // hook asked for exactly that one turn, even when it was the last allowed.
      if (!hasFinishedSteps) stopCause = stopConditionCause(evaluation);
      hasFinishedSteps = true;
    }
  }

  // The released default contract checks the delegation bail AFTER
  // the hook (see the post-hook block below), so `isFinal` here — and the
  // hook's context — is computed WITHOUT bail knowledge. Durable differs by
  // constraint: it consumes the bail before the hook as a hard stop,
  // because its stop lands in a persisted step record and at-least-once
  // redelivery must not let the hook reopen it. The default engine has no
  // persisted record, and its shipped hook contract never saw the bail.
  let isFinal = !shouldContinue || !deps.underMaxSteps || hasFinishedSteps;
  let forceContinue = false;

  if (deps.onIterationComplete && !deps.backgroundTaskPending) {
    try {
      const iterationResult = await deps.onIterationComplete(await deps.buildIterationContext(isFinal));

      if (iterationResult) {
        // The shipped default feedback gate: the LLM must already want to
        // continue. Note there is no budget gate on the injection itself —
        // old main injected feedback even over budget (shipped wart, pinned
        // by tests; fixing it would be a separate, disclosed decision).
        if (iterationResult.feedback && shouldContinue) {
          await deps.injectFeedback(iterationResult.feedback);

          if (iterationResult.continue === false) {
            nextPendingFeedbackStop = true;
            // Inject-but-halt past a matched stopWhen: when stopWhen
            // already matched (hasFinishedSteps), the run stops NOW — the
            // feedback lands in the transcript unused. Durable grants one
            // more feedback turn here; on the default engine that extra turn
            // would change step count, latency, and billing against the
            // released contract.
            if (!hasFinishedSteps) {
              isFinal = false;
            } else if (stopCause === 'max_steps') {
              // On the last allowed step the hook asked to stop, so it owns the
              // cause, as in the plain `continue: false` branch below.
              stopCause = 'iteration_hook';
            }
          } else if (!hasFinishedSteps && policy.hasFiniteMaxSteps && deps.underMaxSteps) {
            // Feedback force-continue requires a FINITE maxSteps:
            // the released default contract never force-continued from the
            // feedback branch on unbounded runs (a hook that always returns
            // feedback must not spin the loop forever).
            isFinal = false;
            forceContinue = true;
          }
        } else if (iterationResult.continue === false && (!hasFinishedSteps || stopCause === 'max_steps')) {
          // `maxSteps` reaches this ladder as a stop condition that matches on the
          // last allowed step. The hook's stop still owns the cause there, as on the
          // durable ladder. The run stops either way; only the attribution differs.
          hasFinishedSteps = true;
          isFinal = true;
          stopCause = 'iteration_hook';
        } else if (iterationResult.continue === true && (hasFinishedSteps || !shouldContinue)) {
          // Resurrection: `{ continue: true }` on a stopped run forces
          // another turn. Inject feedback before reopening the run so the
          // next model call can act on it, matching the durable ladder.
          if (deps.underMaxSteps) {
            if (iterationResult.feedback) {
              await deps.injectFeedback(iterationResult.feedback);
            }
            hasFinishedSteps = false;
            isFinal = false;
            forceContinue = true;
          } else {
            stopCause = 'max_steps';
          }
        }
      }
    } catch (error) {
      // Log error but don't fail the iteration — the pre-hook decision stands.
      deps.logger?.error('Error in onIterationComplete hook:', error);
    }
  }

  // Delegation bail (ctx.bail() from a delegation hook), checked
  // AFTER the hook exactly as the released default contract does. Two
  // shipped consequences preserved deliberately:
  // - the hook above ran with an `isFinal` computed without bail knowledge;
  // - the bail is only consumed when the loop is not already stopping. When
  //   it IS already stopping (`hasFinishedSteps`), the flag is neither read
  //   nor cleared and leaks to the next run of the scope — a shipped wart.
  //   Fixing either is a behavior change to the released contract and ships
  //   separately with its own product decision.
  // The bail wins over a hook resurrection: merge-base projected
  // `isContinued = hasFinishedSteps ? false : isContinued` after this check,
  // which `isFinal = true` (applied after forceContinue by the glue)
  // reproduces exactly.
  if (!hasFinishedSteps && deps.consumeDelegationBail()) {
    if (!isFinal || forceContinue) stopCause = 'delegation';
    isFinal = true;
    forceContinue = false;
  }

  return { isFinal, forceContinue, nextPendingFeedbackStop, ...(isFinal ? { stopCause } : {}) };
}
