import {
  authorTrusted,
  externalSourceForWorkItem,
  isHumanActorId,
  isUpdateEvent,
  workItemSource,
} from '@internal/factory-contract';
import type {
  BoardEventFacts,
  FactoryCommitDecision,
  FactoryRuleActor,
  FactoryRuleCausalEntry,
  FactoryRuleRejectionCode,
  FactoryDispatchFailureCode,
} from '@internal/factory-contract';
import { PROVIDER_AUTH_REQUIRED_ERROR } from '@mastra/code-sdk/auth/provider-auth-error';
import type { MastraCodeState } from '@mastra/code-sdk/schema';
import type {
  AgentController,
  AgentControllerEventListener,
  AgentControllerRequestStateUpdater,
  Session,
} from '@mastra/core/agent-controller';
import { classifyProviderError } from '@mastra/core/error';

import { RequestContext } from '@mastra/core/request-context';
import type { GoalObjectiveRecord } from '@mastra/core/storage';
import type { SubmitPlanResumeData } from '@mastra/core/tools';
import { DispatcherBoardEngine } from '../board-engine/engine.js';
import type { FactoryBoardEngine, FactoryCardSeat, FactoryRunRetry } from '../board-engine/engine.js';
import { cardRuleFacts } from '../boards/card-facts.js';
import {
  boardForWorkItem,
  CHANGE_REQUEST_AUTHOR_METADATA_KEY,
  changeRequestAuthorContext,
  FACTORY_AGENT_ID,
  hasPullRequest,
  isPullRequestCard,
  isTerminalWorkItem,
  isOpenPullRequestSource,
  pullRequestSources,
  pullRequestReviewPhase,
  pullRequestTrustKey,
  resolvePhaseSemantics,
  REVIEW_CONTEXT,
  reviewedChangeRequest,
  selfReviewPhase,
  trustedPullRequestSource,
  UNTRUSTED_PULL_REQUESTS_KEY,
  workItemPhaseSemantics,
} from '../boards/index.js';
import type { BoardRegistry } from '../boards/index.js';
import {
  arrivalRuleFacts,
  closedIssueRuleFacts,
  INTAKE_ROUTE_METADATA_KEY,
  placedByIntakeRoute,
  planEventMove,
  resolveIntake,
  resumeLandingPhase,
} from '../boards/intake-routing.js';
import type { IntakeRoutesReader, SkippedEventRoute } from '../boards/intake-routing.js';
import { autoApprovedExitTool, startsInAutoPhase } from '../boards/phase-automation.js';
import { changeRequestReview } from '../boards/phase-outcomes.js';
import { toBoardSource } from '../boards/project-boards.js';
import type { ProjectBoardSource } from '../boards/project-boards.js';
import { BUILT_IN_EVENT_ROUTES } from '../boards/work-routes.js';
import {
  FACTORY_OPEN_RUN_STALE_MS,
  heartbeatSessionOpenRun,
  isOpenRunLiveElsewhere,
  listSessionOpenRuns,
  listThreadOpenRuns,
  recordSessionRunStart,
  takeOverInterruptedSessionRuns,
  waitForSessionRunAudit,
} from '../session/run-audit.js';
import type { FactoryOpenRun, OpenRunLedger } from '../session/run-audit.js';
import { sessionHoldsWork } from '../session/session-unloader.js';
import { resolvePromptInvocation, resolveSkillInvocation, resolveSkillResumeInvocation } from '../skills/service.js';
import type { SkillSession } from '../skills/service.js';
import type { AuditRecorder } from '../storage/domains/audit/domain.js';
import {
  externalSourceKey,
  FACTORY_RULE_MATERIALIZATION_KEY,
  FactoryRunBindingSupersededError,
  WorkItemSourceConflictError,
  WorkItemUpdateConflictError,
} from '../storage/domains/work-items/base.js';
import type {
  FactoryDecisionProvenance,
  FactoryDeferredDecisionRecord,
  FactoryPendingStartRecord,
  FactoryRunBindingRecord,
  Card,
  WorkItemsStorage,
  UpsertWorkItemResult,
} from '../storage/domains/work-items/base.js';
import type { FactoryRunEndReporter } from '../tools/reports.js';
import { FACTORY_KICKOFF_METADATA_KEY } from '../tools/run-watch.js';
import { withWorkItemDescription } from '../work-items/description-context.js';
import { workItemProviderAdapter } from '../work-items/providers/index.js';
import { decisionOvertaken } from './decision-applicability.js';
import {
  FactoryDispatchError,
  factoryDispatchFailureCode,
  factoryDispatchFailureMetadata,
  FactoryRuleRejectedError,
} from './dispatch-errors.js';
import { isStatusEventDecision } from './event-rules.js';
import { endPhaseGoal, PHASE_GOAL_METADATA_KEY, phaseGoalOf, startPhaseGoal } from './phase-goal.js';
import { latestRunEnd } from './phase-outcome-move.js';
import { causeOf, isProviderCallError, publicFailureReason } from './public-failure-reason.js';
import { isRunBearingDecision } from './run-bearing.js';
import {
  MAX_RUN_ATTEMPTS,
  MAX_RUN_BACKOFF_MS,
  isTerminalFailure,
  retryBackoff as retryAt,
} from './run-retry-policy.js';
import type { FactoryTransitionService } from './transition-service.js';
import { eventRouteIngress, foldUpdate, updateGroup } from './update-fold.js';
import {
  assertFactoryDecisionTarget,
  MAX_FACTORY_RULE_CAUSAL_DEPTH,
  validateFactoryRuleDecision,
} from './validation.js';

const LEASE_MS = 30_000;
/** How long the run waits on a status-comment write; well inside one lease so a slow provider never costs the claim. */
const REVIEW_STATUS_TIMEOUT_MS = 10_000;
// Cadence while dispatches are in flight or a cycle filled its batch. An idle
// dispatcher does not poll: it sleeps until the next row becomes claimable or
// a write wakes it.
const POLL_MS = 1_000;
// Safety net for an idle dispatcher: a wake lost in transit (a pubsub outage, a
// write from a process that does not publish) is picked up within this window.
// Well above Neon's 5-minute autosuspend so an idle database still sleeps.
const IDLE_RECHECK_MS = 60 * 60_000;
const BATCH_SIZE = 10;
const MAX_ATTEMPTS = MAX_RUN_ATTEMPTS;

// Enough for a run that re-plans after reading its own approval, few enough
// that an agent looping on submit_plan reaches a person instead of a bill.
const MAX_PLAN_APPROVALS = 3;
const MAX_ERROR_LENGTH = 512;
const MAX_BACKOFF_MS = MAX_RUN_BACKOFF_MS;
// A run the registry no longer shows never started or ended unobserved:
// checked at this cadence, and failed for retry.
const RUN_REGISTRY_HEARTBEAT_MS = 10 * 60_000;
// A kickoff core sent out as a signal is taken by a run that registers once the run before it has
// released the thread, which on the evented engine can take its lease TTL (15 s by default) plus
// the claim wait (5 s). Failing sooner resends a kickoff core still holds. A thread with no run
// this long after an end dropped the kickoff, or its run died before its first step.
const KICKOFF_HANDOVER_CHECK_MS = 60_000;
// A run the registry still shows past this is a hang, not a slow run: failed
// terminally so the lease and the in-flight slot come back.
const SKILL_COMPLETION_OBSERVATION_TIMEOUT_MS = 6 * 60 * 60_000;
/** Sent to a session whose run died with its worker, so the phase continues on this one. */
export const RESUME_INTERRUPTED_RUN =
  'Your previous run was interrupted because the worker running it stopped. Continue the work you were doing from where it left off. Check what was already done (files, commits, pushes) before repeating any step.';
/**
 * Sent instead of the skill when the board starts a phase again after a run of it ended in error:
 * the session keeps the work that run did rather than starting the phase over.
 */
const RESUME_FAILED_RUN =
  'Your previous run ended before the work was finished. Continue the work you were doing from where it left off. Check what was already done (files, commits, pushes) before repeating any step.';

/**
 * Sent when the board runs a phase once more because its last run ended without reporting the
 * phase's outcome: the agent reports it if the work is done, or carries on and reports it then.
 */
export function noOutcomePing(exitTool?: string): string {
  const report = exitTool ? `call \`${exitTool}\` to report how the phase ended` : 'report how the phase ended';
  return `Your last run ended without reporting how this phase ended. If the phase's work is done, ${report}. Otherwise continue the work from where you left off, and ${report} once it is done.`;
}
// Dispatches can legitimately run for minutes. Woken skill invocations hold
// capacity until their agent run reaches a terminal state; binding preparation
// also runs detached from the poll loop under this concurrency cap.
const MAX_IN_FLIGHT = 10;
const isBookkeepingDecision = (decision: Record<string, unknown>): boolean => !isRunBearingDecision(decision);
/**
 * A wake a person is waiting on: a reply a person sent on the card's pull
 * request or issue, which GitHub typed as a `User` (not an app or bot) with
 * write access, that Factory did not write itself, and that came straight from
 * the webhook rather than from a move or decision it caused. Everything else,
 * including actors with no record of being a person, stays automated.
 */
export const isInteractiveDecision = (
  decision: Record<string, unknown>,
  { actor, causalChain }: FactoryDecisionProvenance,
): boolean =>
  (decision.type === 'sendMessage' || decision.type === 'signalActivity') &&
  decision.idleBehavior !== 'persist' &&
  causalChain.length === 0 &&
  actor?.type === 'github' &&
  actor.human === true &&
  actor.trusted === true &&
  actor.factoryAuthored === false;
const isAutomatedRunDecision = (decision: Record<string, unknown>, provenance: FactoryDecisionProvenance): boolean =>
  isRunBearingDecision(decision) && !isInteractiveDecision(decision, provenance);
const MAX_INTERACTIVE_IN_FLIGHT = 2;
const BOOKKEEPING_MAX_IN_FLIGHT = 4;
// Staleness sweep: legacy/leaked active bindings (item deleted, transition
// path bypassed, or pre-dating terminal-stage revocation) are revoked on a
// slow cadence so the per-tick reconcile walk stays bounded.
const STALE_BINDING_SWEEP_INTERVAL_MS = 10 * 60_000;
const STALE_BINDING_TTL_MS = 24 * 60 * 60_000;
// The bound-thread reconcile pass reads a cursor + messages per binding that
// stepped recently (and every active binding on a much slower cadence); it
// exists to catch results missed at run end, so it runs off the claim path
// rather than on every 1s tick.
const RECONCILE_INTERVAL_MS = 30_000;

/** The card moved on before this run could act; it settles as superseded, not succeeded. */
class FactoryDecisionSuperseded extends Error {}

/**
 * A client stopped the run on purpose (Stop, Esc, /stop). Like a card that moved on, nothing is
 * left for the decision to do: it settles as superseded, neither failed nor retried.
 */
class FactoryRunStopped extends FactoryDecisionSuperseded {}

/** The decision cannot act yet and did nothing: it goes back to the queue and is claimed again later. */
class FactoryDecisionPostponed extends Error {
  constructor(readonly availableAt?: Date) {
    super();
  }
}

/**
 * How long an update waits for more updates to the same card before its routes run: a burst of
 * label or assignee changes within this window becomes one event.
 */
export const UPDATE_BURST_MS = 5_000;

// How often a decision that cannot act yet (a route move waiting on the card's run) is tried again.
const POSTPONE_MS = 10_000;

/** A run that ran and ended in error; the session's own listener reports it to followers. */
class RunEndedInError extends FactoryDispatchError {}

// The Mastra Code credential resolver's own failure; free text that merely mentions credentials does not count.
const CREDENTIAL_RESOLUTION_FAILURE = 'tenant model credential policy could not be resolved';
// The resolver's reason when the request context has no user; it recurs on every retry of the same start.
const NO_AUTHENTICATED_USER = 'the request has no authenticated user';

function httpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  if ('statusCode' in error && typeof error.statusCode === 'number') return error.statusCode;
  return 'status' in error && typeof error.status === 'number' ? error.status : undefined;
}

const OBSERVATIONAL_MEMORY_PROCESSOR = 'observational-memory';
// The model resolver's wording. A memory failure reports it as text only, without the error's name.
const NO_USABLE_CREDENTIAL = /\bno usable \S+ credential is available\b/i;

function isSignInRequired(error: unknown): boolean {
  return error instanceof Error && error.name === PROVIDER_AUTH_REQUIRED_ERROR;
}

function runErrorCode(error: unknown, message: string): FactoryDispatchFailureCode {
  const lower = message.toLowerCase();
  if (lower.includes(CREDENTIAL_RESOLUTION_FAILURE)) {
    return lower.includes(NO_AUTHENTICATED_USER) ? 'run_user_unauthenticated' : 'run_credentials_unavailable';
  }
  if (isSignInRequired(error) || isSignInRequired(causeOf(error)) || NO_USABLE_CREDENTIAL.test(message)) {
    return 'run_sign_in_required';
  }
  const status = httpStatus(error) ?? httpStatus(causeOf(error));
  if (status === 401 || status === 403) return 'run_credentials_unavailable';
  const providerCall = isProviderCallError(error) || isProviderCallError(causeOf(error));
  if (!providerCall) return 'run_failed';
  // Inner model-layer retry, fallback and routing have already run by the time the error reaches the
  // dispatcher, so an exhausted rate limit or quota here is final: replaying the same run re-sends the
  // same request and burns an attempt. Park it for a person instead of rescheduling the whole run.
  const providerKind = classifyProviderError(error);
  if (providerKind === 'auth') return 'run_credentials_unavailable';
  if (providerKind === 'rate_limited' || providerKind === 'quota') return 'run_provider_limited';
  return 'run_failed';
}

function runErrorFailure(label: string, error: unknown): RunEndedInError {
  const cause = (error instanceof Error ? error.message : String(error ?? '')).trim();
  if (!cause) return new RunEndedInError('run_failed', `${label} ended in error.`, { cause: error });
  return new RunEndedInError(runErrorCode(error, cause), `${label} ended in error: ${cause}`, { cause: error });
}

/** The phase run a decision starts, with the role that runs it. */
function invokedSkill(decision: unknown): { role: string } | undefined {
  if (!decision || typeof decision !== 'object') return undefined;
  const value = decision as { type?: unknown; role?: unknown };
  return value.type === 'invokeSkill' && typeof value.role === 'string' ? { role: value.role } : undefined;
}

/** A run in the review seat: a pull request review, unless it is the card's board's self-review. */
function reviewSeatSkill(decision: unknown): { skillName?: unknown } | undefined {
  if (!decision || typeof decision !== 'object') return undefined;
  const value = decision as { type?: unknown; role?: unknown; skillName?: unknown };
  return value.type === 'invokeSkill' && value.role === REVIEW_CONTEXT ? value : undefined;
}

/**
 * Conservative check for observational-memory failures that a retry cannot fix:
 * a provider rejecting the request outright (HTTP 400 / model unsupported /
 * authentication). Anything ambiguous (timeouts, 5xx, rate limits, network
 * blips) is intentionally left retryable to avoid dead-ending a card that would
 * have recovered on its own.
 */
function isPermanentProviderRejection(error: string): boolean {
  const normalized = error.toLowerCase();
  return (
    /\bhttp(?:\/\d(?:\.\d)?)?\s*400\b/.test(normalized) ||
    /\bstatus(?:\s*code)?\s*[:=]?\s*400\b/.test(normalized) ||
    /\b400\s*(?:bad request|status)\b/.test(normalized) ||
    normalized.includes('model not supported') ||
    normalized.includes('model is not supported') ||
    normalized.includes('unsupported model') ||
    normalized.includes('not supported with') ||
    normalized.includes('unauthorized') ||
    normalized.includes('authentication') ||
    (normalized.includes('invalid') && normalized.includes('model'))
  );
}

function watchRun(
  session: Pick<DispatcherSession, 'subscribe' | 'respondToToolSuspension'>,
  {
    timeoutMs,
    autoApprovedTool,
    autoApproving,
    requestContext,
    onAgentEnd,
    label,
    runStillActive,
    storedRunEnd,
    stopRequested,
  }: {
    timeoutMs: number;
    /** The tool this run answers itself when it pauses on it; any other pause waits for a person. */
    autoApprovedTool?: string;
    /** Where the run says which paused calls it is about to answer. */
    autoApproving?: Set<string>;
    /** The run's own request context; resuming an approved plan resolves the session's workspace with it. */
    requestContext?: RequestContext;
    onAgentEnd?: () => Promise<boolean>;
    label: string;
    /** Level-triggered check against the run registry, consulted at every heartbeat the edge-triggered wait misses. */
    runStillActive: () => boolean;
    /**
     * What the stored run records say once the run is not active here: still running in another
     * process, ended (and how), or unknown. A run that moved to another worker ends there, so its
     * `agent_end` never reaches this process.
     */
    storedRunEnd?: () => Promise<'running' | 'complete' | 'aborted' | 'error' | undefined>;
    stopRequested?: () => Promise<boolean>;
  },
) {
  let resolveAgentEnd!: () => void;
  let agentEnd!: Promise<void>;
  let endReason: 'complete' | 'aborted' | 'error' | 'suspended' | undefined;
  let supersededAtEnd: Promise<boolean> | undefined;
  let parked: { toolName: string; toolCallId: string } | undefined;
  let approvals = 0;
  const announced = new Set<string>();
  // Latest observational-memory failure seen on this run. The stream aborts the
  // run when observation/reflection fails, but the abort itself carries no
  // reason — so without this the true cause (e.g. a provider rejecting the OM
  // model) is lost and the abort is retried blindly.
  let omFailure: string | undefined;
  // The run's own error event precedes its `agent_end: 'error'` and is the only place the cause appears.
  let runError: unknown;
  let stoppedByProcessor = false;
  // Re-armed before a redelivery so the second send waits on its own run's
  // ending rather than seeing the one that already resolved.
  const arm = () => {
    endReason = undefined;
    supersededAtEnd = undefined;
    omFailure = undefined;
    runError = undefined;
    stoppedByProcessor = false;
    agentEnd = new Promise<void>(resolve => {
      resolveAgentEnd = resolve;
    });
  };
  arm();
  const unsubscribe = session.subscribe(event => {
    if (event.type === 'agent_end') {
      endReason = event.reason;
      supersededAtEnd = onAgentEnd?.();
      resolveAgentEnd();
      return;
    }
    if (event.type === 'error') {
      runError = event.error;
      // Observational memory also ends a run this way when storage or its model fails, which a retry can fix.
      stoppedByProcessor = event.finishReason === 'tripwire' && event.processorId !== OBSERVATIONAL_MEMORY_PROCESSOR;
      return;
    }
    if (event.type === 'om_observation_failed' || event.type === 'om_buffering_failed') {
      if (event.error) omFailure = event.error;
      return;
    }
    if (event.type === 'tool_suspended') {
      parked = { toolName: event.toolName, toolCallId: event.toolCallId };
      // Said before the run ends on it, so nobody is asked to answer what this run answers itself.
      if (event.toolName === autoApprovedTool && approvals < MAX_PLAN_APPROVALS) {
        announced.add(event.toolCallId);
        autoApproving?.add(event.toolCallId);
      }
      return;
    }
    if (event.type === 'tool_suspension_cancelled' && parked?.toolCallId === event.toolCallId) {
      parked = undefined;
    }
  });
  // Failing a run the registry still shows would kick off a duplicate into a busy session.
  // `registryCheckMs` is how long a missing `agent_end` is waited on before the registry is asked.
  const wait = async (registryCheckMs = RUN_REGISTRY_HEARTBEAT_MS) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const heartbeatMs = Math.min(registryCheckMs, deadline - Date.now());
      if (await waitForAgentEndOrTimeout(agentEnd, heartbeatMs)) return true;
      if (runStillActive()) continue;
      const stored = await storedRunEnd?.();
      if (stored === 'running') continue;
      if (!stored) return false;
      // Another process saw the run end; take its record as this run's `agent_end`.
      endReason = stored;
      supersededAtEnd = onAgentEnd?.();
      return true;
    }
    throw new FactoryDispatchError(
      'run_overdue',
      `${label} is still in flight after ${Math.round(timeoutMs / 3_600_000)} hours and needs a person.`,
    );
  };

  return {
    arm,
    wait,
    supersededAtEnd: () => supersededAtEnd,
    endReason: () => endReason,
    /** The tool the run is parked on, when it ended suspended. */
    parked: () => parked,
    close: () => {
      // A watch that gives up answers nothing more, so its pauses wait for a person again.
      for (const toolCallId of announced) autoApproving?.delete(toolCallId);
      unsubscribe();
    },
    /** The run's own verdict, thrown as what the dispatcher should record. */
    async settle(): Promise<void> {
      let observed = await wait();
      // Past the cap the plan stays parked: the person it waits for sees it in the inbox.
      while (autoApprovedTool && parked?.toolName === autoApprovedTool && approvals < MAX_PLAN_APPROVALS) {
        const { toolCallId } = parked;
        parked = undefined;
        // Counted before the resumed run can pause again, so its next pause is judged against the cap.
        approvals += 1;
        arm();
        try {
          await session.respondToToolSuspension({ resumeData: { action: 'approved' }, toolCallId, requestContext });
        } finally {
          autoApproving?.delete(toolCallId);
        }
        observed = await wait();
      }
      if (!observed) {
        // A completed decision with no observed run end is exactly the
        // silent-stall failure mode: the card advances while nobody works it.
        // Delivery already began, so retrying with a fresh generation could
        // duplicate work whose terminal event was lost.
        throw new FactoryDispatchError(
          'run_terminal_event_missing',
          `${label} terminal event was not observed before timeout.`,
        );
      }
      if (endReason === 'error' && stoppedByProcessor) {
        const reason = runError instanceof Error ? runError.message : String(runError);
        throw new RunEndedInError('run_stopped_by_processor', `${label} was stopped: ${reason}`, { cause: runError });
      }
      if (endReason === 'error') throw runErrorFailure(label, runError);
      if (endReason === 'aborted') {
        if (await stopRequested?.()) throw new FactoryRunStopped();
        // An abort that follows an observational-memory failure is not the
        // usual "process went away" case — the OM stream deliberately aborted
        // the run because observation/reflection failed. Surface that real
        // cause instead of the generic message, and when it is a permanent
        // provider/config rejection (e.g. the OM model is not accepted by the
        // account) fail terminally so retries stop hammering a run that can
        // never succeed until the configuration changes.
        if (omFailure) {
          if (NO_USABLE_CREDENTIAL.test(omFailure)) throw runErrorFailure(label, omFailure);
          if (isPermanentProviderRejection(omFailure)) {
            throw new FactoryDispatchError(
              'run_configuration_invalid',
              `${label} was aborted by an observational-memory failure that will not succeed on retry: ${omFailure}`,
            );
          }
          throw new Error(`${label} was aborted after an observational-memory failure: ${omFailure}`);
        }
        // Nobody marked this run stopped, so the abort is the process going
        // away underneath it — an operator restarting the server. Treating
        // that as terminal dead-ends the card at attempt 1 with nothing on the
        // board to press. A spurious retry is bounded by MAX_ATTEMPTS.
        throw new Error(`${label} was aborted before it finished.`);
      }
    },
  };
}

function waitForAgentEndOrTimeout(agentEnd: Promise<void>, timeoutMs: number): Promise<boolean> {
  return new Promise(resolve => {
    const timeout = setTimeout(() => resolve(false), timeoutMs);
    timeout.unref?.();
    void agentEnd.then(() => {
      clearTimeout(timeout);
      resolve(true);
    });
  });
}

/**
 * Tracks which signals each run on a session took, read off the session's own event order: a run
 * reports a signal when it takes it and reports its end afterwards. Thread storage cannot place a
 * signal's run among the runs around it, because a signal is saved only once its run's step saves.
 */
function watchSignals(session: Pick<DispatcherSession, 'subscribe'>) {
  let takenByRunInFlight = new Set<string>();
  const takenByEndedRuns = new Set<string>();
  const unsubscribe = session.subscribe(event => {
    if (event.type === 'message_start' && event.message.role === 'signal') {
      takenByRunInFlight.add(event.message.id);
      return;
    }
    if (event.type === 'agent_end') {
      for (const signalId of takenByRunInFlight) takenByEndedRuns.add(signalId);
      takenByRunInFlight = new Set();
    }
  });
  return {
    /** Where the run that took one of `signalIds` stands; `undefined` while no run has taken one. */
    runOf(signalIds: ReadonlySet<string>): 'in-flight' | 'ended' | undefined {
      for (const signalId of signalIds) {
        if (takenByRunInFlight.has(signalId)) return 'in-flight';
      }
      for (const signalId of signalIds) {
        if (takenByEndedRuns.has(signalId)) return 'ended';
      }
      return undefined;
    },
    close: unsubscribe,
  };
}

interface SessionOwner {
  userId: string;
  orgId: string;
}

interface FactoryNotificationResult {
  persisted?: Promise<unknown>;
  accepted?: Promise<{
    action?: string;
    output?: { consumeStream(): Promise<unknown> };
  }>;
}

interface DispatcherSession extends SkillSession {
  thread: {
    switch(input: { threadId: string }): Promise<unknown>;
    listActiveMessages(): Promise<Array<{ id: string }>>;
  };
  stream: { isActive(): boolean };
  abort(): void;
  sendSignal(
    input: {
      id: string;
      type: 'user' | 'reactive';
      tagName: string;
      attributes?: { name: string };
      contents: string;
      metadata?: Record<string, unknown>;
    },
    options: { requestContext: RequestContext; requireDelivery?: boolean },
  ): { accepted: Promise<{ accepted: true; runId?: string; action?: string }> };
  subscribe(listener: AgentControllerEventListener): () => void;
  respondToToolSuspension(input: {
    resumeData: SubmitPlanResumeData;
    toolCallId?: string;
    requestContext?: RequestContext;
  }): Promise<void>;
}

type FactoryController = Pick<AgentController<MastraCodeState>, 'getSession' | 'listActiveThreadRuns'>;
type BoundDispatcherSession = Session<MastraCodeState>;

function factoryRequestContext(input: {
  session: BoundDispatcherSession;
  binding: FactoryRunBindingRecord;
  userId: string;
  orgId: string;
}): RequestContext {
  const { session, binding, userId, orgId } = input;
  const requestContext = new RequestContext();
  requestContext.set('user', { workosId: userId, organizationId: orgId });
  requestContext.set('controller', {
    state: session.state.get(),
    getState: () => session.state.get(),
    // The workspace factory pins the session root through this context.
    setState: (updates: Partial<MastraCodeState>) => session.state.set(updates),
    updateState: <TResult>(updater: AgentControllerRequestStateUpdater<MastraCodeState, TResult>) =>
      session.state.update(updater),
    sessionId: binding.sessionId,
    threadId: binding.threadId,
    resourceId: binding.resourceId,
    session: {
      id: session.identity.getId(),
      ownerId: session.identity.getOwnerId(),
      modelId: session.model.get() ?? '',
    },
    workspace: session.getWorkspace(),
  });
  return requestContext;
}

export interface FactoryBindingPreparationInput {
  record: FactoryDeferredDecisionRecord;
  item: Card;
  role: string;
  expectedBindingId?: string;
}

export type FactoryReviewStatusPhase = 'queued' | 'reviewing' | 'retrying' | 'completed' | 'failed' | 'cancelled';

/** One step of a review run, identified by the decision that started it. */
export interface FactoryReviewStatusEvent {
  orgId: string;
  factoryProjectId: string;
  workItemId: string;
  run: string;
  requestedAt: Date;
  generation: number;
  attempt: number;
  phase: FactoryReviewStatusPhase;
  /** When the agent was handed the review; set on the 'reviewing' step. */
  startedAt?: Date;
  /** The session running the review, on every step after it was delivered, so the status can link to it. */
  session?: { sessionId: string; threadId: string };
  /** When the run ended; set on final steps. */
  endedAt?: Date;
  /** Why the run failed or will retry, already sanitized. */
  reason?: string;
  /** A final step for a run an earlier attempt started: the comment's recorded start still applies. */
  replayed?: true;
}

export type FactoryReviewStatusReporter = (event: FactoryReviewStatusEvent) => Promise<void>;

export interface FactoryDecisionDispatcherOptions {
  audit?: AuditRecorder;
  /** The shared open-run ledger. Without it, runs are neither recorded on it nor resumed from it. */
  openRuns?: OpenRunLedger;
  controller: FactoryController;
  transitionService: Pick<FactoryTransitionService, 'transition' | 'configVersion'>;
  /** The engine the dispatcher's own stage moves go through; defaults to one over `transitionService`. */
  boardEngine?: FactoryBoardEngine;
  storage: WorkItemsStorage;
  /** Installed boards; defaults to the built-in Work and Review boards. */
  boards?: BoardRegistry | ProjectBoardSource;
  /** The project's intake routes, which place newly filed linked cards. Without it, decisions place cards as they say. */
  intakeRoutes?: IntakeRoutesReader;
  ownerId?: string;
  reconcileToolResults?: () => Promise<void>;
  reconcileRunBinding?: (binding: FactoryRunBindingRecord) => Promise<void>;
  prepareBinding?: (input: FactoryBindingPreparationInput) => Promise<void>;
  /** Persist a binding and pending start for a named phase agent before completing its deferred decision. */
  preparePhaseKickoff?: (input: {
    record: FactoryDeferredDecisionRecord;
    decision: Extract<FactoryCommitDecision, { type: 'invokeSkill' }>;
  }) => Promise<void>;
  /**
   * Starts every pending kickoff, Factory agent included, without an OSS session. Before the first
   * attempt the dispatcher clears the binding's stop request. On a later attempt it keeps a stop,
   * since an earlier call may have started the run it is about, and settles the kickoff as stopped
   * without calling this. It skips credential priming, recording the run start (audit and open runs)
   * and reporting the run end (phase-outcome application or the run-incomplete check), so the host
   * owns those. Must be idempotent per `record.kickoffKey`: the dispatcher may call it again after a
   * lease loss and does not store the receipt.
   *
   * The kickoff is settled once this returns. The host reports its run's end to the board engine:
   * a run that ended, with or without the phase's outcome, through `runEnded` with `startAgain`
   * naming the attempt, a stopped one through `runStopped`, and a failed one through `runFailed`
   * with `startAgain` naming the binding, so the engine, which needs `runFailed`, decides whether
   * the kickoff starts again. A run that ended without the outcome, on a phase that names a goal or
   * an exit tool, runs once more, and that attempt carries `ping`, the message asking the agent for it. `resume` is set on every attempt
   * after the first, and on the first attempt of a run that re-entered its phase (a person's Retry,
   * say): an earlier run may have done part of the phase, so the host should continue that work
   * rather than start it over.
   */
  executePhaseKickoff?: (input: {
    record: FactoryPendingStartRecord;
    binding: FactoryRunBindingRecord;
    item: Card;
    startedBy: string;
    resume: boolean;
    /**
     * Set when the board runs the phase once more because the host's last run ended without the
     * phase's outcome: the message to send the agent instead of the kickoff, asking for it.
     */
    ping?: string;
  }) => Promise<{ runId: string } | { notificationId: string }>;
  /** Called before a skill run starts on a card's bound session, once the session is up. Failures are logged, never fatal. */
  beforeSkillRun?: (input: {
    item: Card;
    binding: FactoryRunBindingRecord;
    session: BoundDispatcherSession;
  }) => Promise<void>;
  primeCredentials?: (tenant: { orgId: string; userId: string }) => Promise<void>;
  /**
   * Told when a run fails terminally at dispatch, so whoever follows the item
   * hears about failures no run end covers. How runs end is reported by the
   * per-session listener (`observeSessionRunReports`). Never throws.
   */
  reportRunEnd?: FactoryRunEndReporter;
  /**
   * Told each step of a pull request review run: accepted, started, retrying,
   * and how it ended. Driven by the dispatcher rather than the agent, so a run
   * that crashes or is cancelled still reports its end. Must not throw.
   */
  reportReviewStatus?: FactoryReviewStatusReporter;
  /** Dismisses superseded Factory change requests on a GitHub pull request. */
  dismissStaleReviews?: (decision: Extract<FactoryCommitDecision, { type: 'dismissStaleReviews' }>) => Promise<void>;
  resolveLinkedWorkItemParentId?: (input: {
    orgId: string;
    factoryProjectId: string;
    decision: Extract<FactoryCommitDecision, { type: 'upsertLinkedWorkItem' }>;
  }) => Promise<string | null>;
  /** `false` spends a linked-card decision unfiled: its Factory project was deleted after the decision committed. */
  factoryProjectExists?: (tenant: { orgId: string; factoryProjectId: string }) => Promise<boolean>;
  maxInFlight?: number;
  /**
   * Run slots this process keeps for wakes a person is waiting on (see
   * `isInteractiveDecision`), on top of `maxInFlight`. Defaults to 2.
   */
  maxInteractiveInFlight?: number;
  /** How often the stale-binding sweep runs. Defaults to 10 minutes. */
  staleBindingSweepIntervalMs?: number;
  /** Active bindings older than this are revoked by the sweep. Defaults to 24 hours. */
  staleBindingTtlMs?: number;
  /**
   * Whether the organization still owns the durable session row a binding names. The
   * stale-binding sweep treats `false` as the session being gone for good; a throw means
   * unknown and keeps the binding. Without it, the sweep cannot tell an orphan from an
   * unloaded session and keeps every binding on a card in its working phase.
   */
  durableSessionExists?: (session: { orgId: string; sessionId: string }) => Promise<boolean>;
  /** How often the bound-thread reconcile walk runs. Defaults to 30 seconds. */
  reconcileIntervalMs?: number;
  /**
   * How long a run the registry still shows in flight is observed before it fails as overdue. Defaults to 6 hours.
   * A run the registry no longer shows fails for retry at the next ten-minute heartbeat instead.
   */
  skillCompletionObservationTimeoutMs?: number;
}

function positiveMs(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

// Provider and source-control key prefixes; run errors carry provider text verbatim.
const KEY_SHAPED_TOKEN =
  /\b(?:sk-[A-Za-z0-9_-]{3,}|gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[abprs]-[A-Za-z0-9-]{10,})/g;

// Mixed-case alphanumeric runs read as keys; lowercase hex SHAs, UUIDs, path segments and
// hyphenated names such as branches stay readable.
function looksLikeSecret(token: string): boolean {
  return /[A-Z]/.test(token) && /[a-z]/.test(token) && /\d/.test(token) && /[A-Za-z0-9]{16,}/.test(token);
}

// Base64 keys can contain `/`. A `/`-joined token is redacted whole unless one of its pieces is a
// plain word, which paths and branches nearly always have (`fix`, `cache`, `Users`, `Documents`);
// those are redacted piece by piece instead.
function redactSecretRun(token: string): string {
  if (looksLikeSecret(token) && !token.split('/').some(piece => /^[A-Za-z][a-z]+$/.test(piece))) return '[redacted]';
  return token.replace(/[A-Za-z0-9_+=-]{24,}/g, piece =>
    looksLikeSecret(piece) || isGroupedKey(piece) ? '[redacted]' : piece,
  );
}

// Keys printed in `-`/`_` groups (`x7Kp9-Qm2Rt-…`) have no long unbroken run, but every group mixes
// upper, lower and digits; branch and identifier words such as `Parked-snapshot-lease2-loss` do not.
function isGroupedKey(token: string): boolean {
  const groups = token.split(/[-_]/);
  return groups.length >= 4 && groups.every(group => /[A-Z]/.test(group) && /[a-z]/.test(group) && /\d/.test(group));
}

function sanitizeDispatchError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message
      .replace(KEY_SHAPED_TOKEN, '[redacted]')
      .replace(/\b[A-Za-z0-9_+=/-]{24,}/g, redactSecretRun)
      // `Authorization: Bearer <value>` names the scheme first; consume it so the value goes too.
      .replace(/\b(?:bearer|token|api[-_ ]?key|authorization)\s*[:=]?\s*(?:bearer\s+)?[^\s,;]+/gi, '[redacted]')
      .slice(0, MAX_ERROR_LENGTH)
  );
}

function externalSourceForDecision(decision: Extract<FactoryCommitDecision, { type: 'upsertLinkedWorkItem' }>) {
  return externalSourceForWorkItem(decision.source, decision.sourceKey, decision.url ?? undefined);
}

function deferredActor(record: FactoryDeferredDecisionRecord): FactoryRuleActor {
  const actor = record.actor;
  if (
    actor?.type === 'github' &&
    typeof actor.login === 'string' &&
    typeof actor.trusted === 'boolean' &&
    typeof actor.factoryAuthored === 'boolean'
  ) {
    return {
      type: 'github',
      login: actor.login,
      trusted: actor.trusted,
      factoryAuthored: actor.factoryAuthored,
    };
  }
  if (
    actor?.type === 'gitlab' &&
    typeof actor.username === 'string' &&
    typeof actor.trusted === 'boolean' &&
    typeof actor.factoryAuthored === 'boolean'
  ) {
    return {
      type: 'gitlab',
      username: actor.username,
      trusted: actor.trusted,
      factoryAuthored: actor.factoryAuthored,
    };
  }
  return { type: 'system', id: 'factory-rule-dispatcher' };
}

function externalActor(actor: FactoryDeferredDecisionRecord['actor']): boolean {
  return actor !== null && actor.type !== 'human' && actor.type !== 'agent' && actor.type !== 'system';
}

/** A run start asks for consent; an external event asks before pulling a card back into a working lane. */
function requestsConsent(
  boards: BoardRegistry,
  record: FactoryDeferredDecisionRecord,
  decision: FactoryCommitDecision,
): boolean {
  if (decision.type === 'invokeSkill') return true;
  if (decision.type !== 'transition' || !externalActor(record.actor)) return false;
  // Fail closed: a phase the installed board does not declare is treated as working, so consent is asked.
  return (resolvePhaseSemantics(boards, decision.board, decision.stage)?.kind ?? 'working') === 'working';
}

function leaseIdentity(
  record: Pick<FactoryDeferredDecisionRecord | FactoryPendingStartRecord, 'id' | 'orgId' | 'factoryProjectId'>,
  ownerId: string,
) {
  return { id: record.id, orgId: record.orgId, factoryProjectId: record.factoryProjectId, ownerId };
}

async function awaitNotification(
  send: () => Promise<FactoryNotificationResult>,
  requireDelivery = false,
): Promise<{ action?: string } | undefined> {
  try {
    const notification = await send();
    const [, accepted] = await Promise.all([notification.persisted, notification.accepted]);
    if (!accepted) {
      if (requireDelivery) {
        throw new FactoryDispatchError(
          'notification_delivery_failed',
          'Factory notification was persisted without agent delivery.',
        );
      }
      return undefined;
    }
    if (!requireDelivery) return accepted;
    if (accepted.action === 'wake') {
      if (!accepted.output) {
        throw new FactoryDispatchError('notification_delivery_failed', 'Factory notification wake had no output.');
      }
      await accepted.output.consumeStream();
      return accepted;
    }
    if (accepted.action !== 'deliver') {
      throw new FactoryDispatchError(
        'notification_delivery_failed',
        `Factory notification did not reach the agent (${String(accepted.action)}).`,
      );
    }
    return accepted;
  } catch (error) {
    if (error instanceof FactoryDispatchError) throw error;
    throw new FactoryDispatchError(
      'notification_delivery_failed',
      `Factory notification delivery failed: ${sanitizeDispatchError(error)}`,
      { cause: error },
    );
  }
}

/** Card metadata key: the facts each linked pull request joined the card with, by its trust key. */
const LINKED_PULL_REQUESTS_KEY = 'linkedPullRequests';

interface LinkFacts {
  trusted: boolean;
  phase: string | null;
  hasPullRequest: boolean;
}

function linkedPullRequests(metadata: Record<string, unknown> | null | undefined): Record<string, LinkFacts> {
  const links = metadata?.[LINKED_PULL_REQUESTS_KEY];
  return links && typeof links === 'object' && !Array.isArray(links) ? (links as Record<string, LinkFacts>) : {};
}

/**
 * A pull request's link to `card`, read off the card it joins. Only another trusted, open pull
 * request counts as one the card already has: an outsider's can't keep a maintainer's from Review.
 */
function linkFacts(card: Card, trusted: boolean, trustKey: string): LinkFacts {
  return {
    trusted,
    phase: card.stages.length === 1 ? card.stages[0]! : null,
    hasPullRequest: pullRequestSources(card).some(
      source =>
        pullRequestTrustKey(source) !== trustKey &&
        isOpenPullRequestSource(source) &&
        trustedPullRequestSource(card, source),
    ),
  };
}

/**
 * Whether a working-phase run changed its card. A push records which session authors the card's
 * change request; that write is bookkeeping, not the phase's work, so a run that only pushed and
 * ended without an outcome is still run again.
 */
function didPhaseWork(before: Card, after: Card): boolean {
  if (after.revision === before.revision) return false;
  const comparable = (card: Card) => {
    const { [CHANGE_REQUEST_AUTHOR_METADATA_KEY]: _author, ...metadata } = card.metadata ?? {};
    const { revision: _revision, updatedAt: _updatedAt, changedAt: _changedAt, ...rest } = card;
    return JSON.stringify({ ...rest, metadata });
  };
  return comparable(after) !== comparable(before);
}

export class FactoryDecisionDispatcher {
  readonly #audit?: AuditRecorder;
  readonly #openRuns?: OpenRunLedger;
  readonly #controller: FactoryController;
  readonly #boardEngine: FactoryBoardEngine;
  readonly #boards: ProjectBoardSource;
  readonly #intakeRoutes?: IntakeRoutesReader;
  /** Forced on every project; undefined: each project's own setting. */
  readonly #storage: WorkItemsStorage;
  readonly #ownerId: string;
  readonly #autoApproving = new Set<string>();
  readonly #reconcileToolResults?: () => Promise<void>;
  readonly #reconcileRunBinding?: FactoryDecisionDispatcherOptions['reconcileRunBinding'];
  readonly #prepareBinding?: (input: FactoryBindingPreparationInput) => Promise<void>;
  readonly #preparePhaseKickoff?: FactoryDecisionDispatcherOptions['preparePhaseKickoff'];
  readonly #executePhaseKickoff?: FactoryDecisionDispatcherOptions['executePhaseKickoff'];
  readonly #beforeSkillRun?: FactoryDecisionDispatcherOptions['beforeSkillRun'];
  readonly #primeCredentials?: (tenant: { orgId: string; userId: string }) => Promise<void>;
  readonly #reportRunEnd?: FactoryRunEndReporter;
  readonly #dismissStaleReviews?: FactoryDecisionDispatcherOptions['dismissStaleReviews'];
  readonly #reportReviewStatus?: FactoryReviewStatusReporter;
  /** Review attempts that already said `queued`, and those that watched their run start. */
  readonly #reviewQueued = new WeakSet<FactoryDeferredDecisionRecord>();
  readonly #reviewWatched = new WeakSet<FactoryDeferredDecisionRecord>();
  /** Re-claims that found an earlier attempt's kickoff landed and its run already over. */
  readonly #reviewReplayed = new WeakSet<FactoryDeferredDecisionRecord>();
  /** The session a review run was delivered to, so every later status step can link it. */
  readonly #reviewSessions = new WeakMap<FactoryDeferredDecisionRecord, { sessionId: string; threadId: string }>();
  /** The resume reserved for a lost run, until its continuation runs. */
  readonly #reservedResumes = new WeakMap<FactoryDeferredDecisionRecord, string>();
  /** Last pending status-comment write per run, so writes stay ordered. */
  /**
   * Per review run: the write chain, the newest step issued, and how many
   * writes were issued and how far the landed ones reach, so a write that
   * outlived its wait and landed after a newer one can be repaired.
   */
  readonly #reviewStatusRuns = new Map<
    string,
    { tail: Promise<void>; issued: number; landed: number; latest: FactoryReviewStatusEvent }
  >();
  readonly #resolveLinkedWorkItemParentId?: FactoryDecisionDispatcherOptions['resolveLinkedWorkItemParentId'];
  readonly #factoryProjectExists?: FactoryDecisionDispatcherOptions['factoryProjectExists'];
  readonly #maxInFlight: number;
  readonly #maxInteractiveInFlight: number;
  readonly #staleBindingSweepIntervalMs: number;
  readonly #staleBindingTtlMs: number;
  readonly #durableSessionExists?: (session: { orgId: string; sessionId: string }) => Promise<boolean>;
  #lastStaleBindingSweepAt?: Date;
  readonly #reconcileIntervalMs: number;
  readonly #skillCompletionObservationTimeoutMs: number;
  #lastReconcileAt?: Date;
  #reconcileInFlight?: Promise<void>;
  /** A reconcile is due once activity stops, to drain results of runs that just ended. */
  #reconcileOwed = true;
  /** Last step seen on a bound session thread; counts as activity for one reconcile interval. */
  #lastBoundThreadRunAt?: number;
  #started = false;
  #stopping = false;
  #wakeRequested = false;
  #unsubscribeClaimableWork?: () => void;
  #loop?: Promise<void>;
  #timer?: ReturnType<typeof setTimeout>;
  /** Starts and run-bearing decisions; capped by `maxInFlight`. */
  readonly #runInFlight = new Set<Promise<void>>();
  /** Wakes a person is waiting on; capped by `maxInteractiveInFlight`, borrowing free run slots past it. */
  readonly #interactiveInFlight = new Set<Promise<void>>();
  /** Fast board bookkeeping (transitions, linked-card upserts); its own small cap. */
  readonly #bookkeepingInFlight = new Set<Promise<void>>();
  /** Background work awaited on stop but outside both caps. */
  readonly #backgroundInFlight = new Set<Promise<void>>();
  readonly #bindingSkillRuns = new Map<string, Promise<void>>();

  constructor(options: FactoryDecisionDispatcherOptions) {
    this.#audit = options.audit;
    this.#openRuns = options.openRuns;
    this.#controller = options.controller;
    this.#boardEngine =
      options.boardEngine ??
      new DispatcherBoardEngine({
        transitionService: options.transitionService,
        workItems: options.storage,
        boards: toBoardSource(options.boards),
      });
    this.#boards = toBoardSource(options.boards);
    this.#intakeRoutes = options.intakeRoutes;
    this.#storage = options.storage;
    this.#ownerId = options.ownerId ?? `factory-dispatcher:${globalThis.crypto.randomUUID()}`;
    this.#reconcileToolResults = options.reconcileToolResults;
    this.#reconcileRunBinding = options.reconcileRunBinding;
    this.#prepareBinding = options.prepareBinding;
    if (options.preparePhaseKickoff && !options.executePhaseKickoff) {
      throw new Error('preparePhaseKickoff requires executePhaseKickoff.');
    }
    // A host's failed run starts again only when the board engine decides so and opens its kickoff.
    if (options.executePhaseKickoff && !this.#boardEngine.runFailed) {
      throw new Error('executePhaseKickoff requires a board engine with runFailed, such as the workflow board engine.');
    }
    this.#preparePhaseKickoff = options.preparePhaseKickoff;
    this.#executePhaseKickoff = options.executePhaseKickoff;
    this.#beforeSkillRun = options.beforeSkillRun;
    this.#primeCredentials = options.primeCredentials;
    this.#reportRunEnd = options.reportRunEnd;
    this.#dismissStaleReviews = options.dismissStaleReviews;
    this.#reportReviewStatus = options.reportReviewStatus;
    this.#resolveLinkedWorkItemParentId = options.resolveLinkedWorkItemParentId;
    this.#factoryProjectExists = options.factoryProjectExists;
    const maxInFlight = options.maxInFlight ?? MAX_IN_FLIGHT;
    this.#maxInFlight = Number.isFinite(maxInFlight) && maxInFlight > 0 ? Math.floor(maxInFlight) : MAX_IN_FLIGHT;
    const maxInteractiveInFlight = options.maxInteractiveInFlight ?? MAX_INTERACTIVE_IN_FLIGHT;
    this.#maxInteractiveInFlight =
      Number.isFinite(maxInteractiveInFlight) && maxInteractiveInFlight >= 0
        ? Math.floor(maxInteractiveInFlight)
        : MAX_INTERACTIVE_IN_FLIGHT;
    this.#staleBindingSweepIntervalMs = positiveMs(
      options.staleBindingSweepIntervalMs,
      STALE_BINDING_SWEEP_INTERVAL_MS,
    );
    this.#staleBindingTtlMs = positiveMs(options.staleBindingTtlMs, STALE_BINDING_TTL_MS);
    this.#durableSessionExists = options.durableSessionExists;
    this.#reconcileIntervalMs = positiveMs(options.reconcileIntervalMs, RECONCILE_INTERVAL_MS);
    this.#skillCompletionObservationTimeoutMs = positiveMs(
      options.skillCompletionObservationTimeoutMs,
      SKILL_COMPLETION_OBSERVATION_TIMEOUT_MS,
    );
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#stopping = false;
    this.#unsubscribeClaimableWork = this.#storage.onClaimableWork(() => this.wake());
    this.wake();
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    this.#unsubscribeClaimableWork?.();
    this.#unsubscribeClaimableWork = undefined;
    this.#clearTimer();
    await this.#loop;
    await Promise.allSettled([
      ...this.#runInFlight,
      ...this.#interactiveInFlight,
      ...this.#bookkeepingInFlight,
      ...this.#backgroundInFlight,
    ]);
    this.#started = false;
    this.#stopping = false;
  }

  /**
   * Runs a dispatch cycle now. Called after any write that leaves claimable
   * work, locally or from another replica via pubsub. A wake during a running
   * cycle makes the loop run once more instead of starting a second loop.
   */
  wake(): void {
    if (!this.#started || this.#stopping) return;
    this.#wakeRequested = true;
    if (this.#loop) return;
    this.#clearTimer();
    this.#loop = this.#runLoop();
  }

  /**
   * A run is stepping on a bound session thread. Interactive runs queue no
   * work, so without this an idle loop would never see them and the trailing
   * reconcile for results they leave behind would not happen. Each step keeps
   * the loop active for one reconcile interval; only the first step after a
   * settled pass wakes it, since an owed pass already rechecks every interval.
   */
  noteBoundThreadRun(): void {
    if (!this.#reconcileToolResults) return;
    this.#lastBoundThreadRunAt = Date.now();
    if (this.#reconcileOwed) return;
    this.#reconcileOwed = true;
    this.wake();
  }

  /**
   * Run slots this process holds now, out of its caps. Per process: other
   * replicas keep their own. `inUse` counts automated slots, including any a
   * person's wake borrowed once the interactive reserve was full.
   */
  runSlots(): { inUse: number; cap: number; interactive: { inUse: number; cap: number } } {
    return {
      inUse: this.#runInFlight.size,
      cap: this.#maxInFlight,
      interactive: { inUse: this.#interactiveInFlight.size, cap: this.#maxInteractiveInFlight },
    };
  }

  async runOnce(now = new Date()): Promise<void> {
    void this.#maybeSweepStaleBindings(now);
    this.#maybeReconcileToolResults(now);
    const { dispatches } = await this.#claimAndStart(now);
    await Promise.all(dispatches);
  }

  #clearTimer(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  async #runLoop(): Promise<void> {
    let delay = POLL_MS;
    do {
      this.#wakeRequested = false;
      try {
        delay = await this.#cycle();
      } catch (error) {
        console.error('Factory decision dispatch cycle failed', sanitizeDispatchError(error));
        delay = POLL_MS;
      }
    } while (this.#wakeRequested && !this.#stopping);
    // No await between the loop exit and clearing #loop, so a wake() can
    // never land in between and be lost.
    this.#loop = undefined;
    if (this.#stopping) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.wake();
    }, delay);
    this.#timer.unref?.();
  }

  /** One loop cycle; returns the delay until the next one. */
  async #cycle(): Promise<number> {
    const now = new Date();
    // Fire-and-forget like the reconcile walk: the sweep reads every active
    // binding, so awaiting it would stretch the cycle as the active set grows.
    void this.#maybeSweepStaleBindings(now);
    // Tool results only come from runs, so the reconcile walk follows local
    // activity, plus one trailing pass after it stops.
    const active =
      this.#runInFlight.size > 0 ||
      this.#interactiveInFlight.size > 0 ||
      this.#bookkeepingInFlight.size > 0 ||
      this.#controller.listActiveThreadRuns().length > 0 ||
      (this.#lastBoundThreadRunAt !== undefined &&
        now.getTime() - this.#lastBoundThreadRunAt < this.#reconcileIntervalMs);
    if (!this.#reconcileToolResults) this.#reconcileOwed = false;
    else if (active) this.#reconcileOwed = true;
    if (this.#reconcileOwed && this.#maybeReconcileToolResults(now) && !active) this.#reconcileOwed = false;

    let full: boolean;
    try {
      const claimed = await this.#claimAndStart(now);
      full = claimed.full;
      for (const dispatch of claimed.dispatches) {
        dispatch.catch(error => {
          console.error('Factory decision dispatch failed', sanitizeDispatchError(error));
        });
      }
    } catch (error) {
      console.error('Factory decision dispatch cycle failed', sanitizeDispatchError(error));
      return POLL_MS;
    }
    if (
      full ||
      this.#runInFlight.size > 0 ||
      this.#interactiveInFlight.size > 0 ||
      this.#bookkeepingInFlight.size > 0
    ) {
      return POLL_MS;
    }

    const dueTimes: number[] = [];
    if (this.#reconcileOwed) {
      dueTimes.push((this.#lastReconcileAt?.getTime() ?? 0) + this.#reconcileIntervalMs);
    }
    try {
      // Covers future retries and leases left behind by a crashed replica.
      const nextClaimableAt = await this.#storage.nextClaimableAt();
      if (nextClaimableAt) dueTimes.push(nextClaimableAt.getTime());
    } catch (error) {
      console.error('Factory decision dispatch cycle failed', sanitizeDispatchError(error));
      return POLL_MS;
    }
    return Math.max(POLL_MS, Math.min(Math.min(...dueTimes, Infinity) - Date.now(), IDLE_RECHECK_MS));
  }

  /**
   * Claims a batch and starts dispatches without awaiting their completion.
   * Dispatches can legitimately take minutes (skill kickoffs consume the
   * agent's run stream; binding preparation provisions sandboxes), so awaiting
   * them here would freeze the poll loop and starve every other queued
   * decision. In-flight records stay protected from re-claim by lease renewal.
   */
  async #claimAndStart(now: Date): Promise<{ dispatches: Array<Promise<void>>; full: boolean }> {
    let full = false;
    const leaseExpiresAt = new Date(now.getTime() + LEASE_MS);
    const dispatches: Array<Promise<void>> = [];
    // Run slots are held for whole agent runs (minutes), so bookkeeping that
    // only mirrors the board is claimed from its own pool and never waits
    // behind them.
    const startCapacity = this.#maxInFlight - this.#runInFlight.size;
    if (startCapacity > 0) {
      const limit = Math.min(BATCH_SIZE, startCapacity);
      // Starts are claimed before deferred decisions: a pending start is a user
      // waiting on a brand-new session, while a deferred decision is a background
      // continuation of one that is already running. A deep decision queue must
      // never starve new sessions out of the tick.
      const starts = await this.#storage.claimPendingStarts({
        ownerId: this.#ownerId,
        now,
        leaseExpiresAt,
        limit,
      });
      full ||= starts.length >= limit;
      dispatches.push(...starts.map(start => this.#track(this.#runInFlight, this.#dispatchPendingStart(start, now))));
    }
    // A person's wake comes next, into its own reserve and then into any free
    // run slot, so it never waits behind hours of automated runs. Each claimed
    // wake is tracked in the pool whose slot it took.
    const reserveCapacity = Math.max(0, this.#maxInteractiveInFlight - this.#interactiveInFlight.size);
    const interactiveCapacity = reserveCapacity + Math.max(0, this.#maxInFlight - this.#runInFlight.size);
    if (interactiveCapacity > 0) {
      const limit = Math.min(BATCH_SIZE, interactiveCapacity);
      const decisions = await this.#storage.claimDeferredDecisions({
        ownerId: this.#ownerId,
        now,
        leaseExpiresAt,
        limit,
        decisionFilter: isInteractiveDecision,
      });
      full ||= decisions.length >= limit;
      dispatches.push(
        ...decisions.map((decision, index) =>
          this.#track(
            index < reserveCapacity ? this.#interactiveInFlight : this.#runInFlight,
            this.#dispatchDecision(decision, now),
          ),
        ),
      );
    }
    const runCapacity = this.#maxInFlight - this.#runInFlight.size;
    if (runCapacity > 0) {
      const limit = Math.min(BATCH_SIZE, runCapacity);
      const decisions = await this.#storage.claimDeferredDecisions({
        ownerId: this.#ownerId,
        now,
        leaseExpiresAt,
        limit,
        decisionFilter: isAutomatedRunDecision,
      });
      full ||= decisions.length >= limit;
      dispatches.push(
        ...decisions.map(decision => this.#track(this.#runInFlight, this.#dispatchDecision(decision, now))),
      );
    }
    const bookkeepingCapacity = BOOKKEEPING_MAX_IN_FLIGHT - this.#bookkeepingInFlight.size;
    if (bookkeepingCapacity > 0) {
      const limit = Math.min(BATCH_SIZE, bookkeepingCapacity);
      const decisions = await this.#storage.claimDeferredDecisions({
        ownerId: this.#ownerId,
        now,
        leaseExpiresAt,
        limit,
        decisionFilter: isBookkeepingDecision,
      });
      full ||= decisions.length >= limit;
      dispatches.push(
        ...decisions.map(decision => this.#track(this.#bookkeepingInFlight, this.#dispatchDecision(decision, now))),
      );
    }
    return { dispatches, full };
  }

  /**
   * Throttled, coalesced, non-blocking bound-thread reconcile: dispatch
   * claiming never waits behind cursor + message reads, and overlapping runs
   * are skipped while one is still in flight.
   */
  #maybeReconcileToolResults(now: Date): boolean {
    if (!this.#reconcileToolResults || this.#reconcileInFlight) return false;
    if (this.#lastReconcileAt && now.getTime() - this.#lastReconcileAt.getTime() < this.#reconcileIntervalMs) {
      return false;
    }
    this.#lastReconcileAt = now;
    const run = this.#reconcileToolResults()
      .catch(error => {
        console.error('Factory tool-result reconcile failed', sanitizeDispatchError(error));
      })
      .finally(() => {
        this.#reconcileInFlight = undefined;
      });
    this.#reconcileInFlight = run;
    this.#track(this.#backgroundInFlight, run);
    return true;
  }

  /** Slow-cadence revocation of leaked/legacy bindings; failures never block the claim path. */
  async #maybeSweepStaleBindings(now: Date): Promise<void> {
    // The first tick only anchors the cadence: sweeping at boot would race the
    // startup reconcile that is still draining trailing tool results.
    if (!this.#lastStaleBindingSweepAt) {
      this.#lastStaleBindingSweepAt = now;
      return;
    }
    if (now.getTime() - this.#lastStaleBindingSweepAt.getTime() < this.#staleBindingSweepIntervalMs) return;
    this.#lastStaleBindingSweepAt = now;
    try {
      const revoked = await this.#storage.revokeStaleRunBindings({
        olderThan: new Date(now.getTime() - this.#staleBindingTtlMs),
        now,
        // A run parked on a person, or resumed after one answered, is alive however
        // old its binding is. The session must still be on the binding's thread: its
        // suspension and run state belong to that thread. A failed session lookup revokes.
        keep: async binding => {
          // A deleted durable session is gone for good: no restart or reload brings its
          // binding back to work, whatever phase its card sits in or what a loaded copy of
          // the session still reports. Only a run still live on the binding keeps it.
          let owned: boolean;
          try {
            owned = this.#durableSessionExists
              ? await this.#durableSessionExists({ orgId: binding.orgId, sessionId: binding.sessionId })
              : true;
          } catch (error) {
            console.warn(
              `Factory stale-binding sweep kept binding card=${binding.workItemId} session=${binding.sessionId}: could not read its session`,
              sanitizeDispatchError(error),
            );
            return true;
          }
          if (!owned) {
            try {
              return await this.#orphanStillRuns(binding, now);
            } catch (error) {
              console.warn(
                `Factory stale-binding sweep kept binding card=${binding.workItemId} session=${binding.sessionId}: could not read its runs`,
                sanitizeDispatchError(error),
              );
              return true;
            }
          }
          // Age alone says nothing about a card that is still open in the phase this
          // binding works: the session is between turns, not leaked. Revoking it takes
          // the card's tools and updates away, and the card then sits until a person
          // moves it. A run starting for the card elsewhere still replaces the binding.
          try {
            if (await this.#worksOpenCard(binding)) return true;
          } catch (error) {
            // Not knowing is no reason to cut a session off: the next sweep asks again.
            console.warn(
              `Factory stale-binding sweep kept binding card=${binding.workItemId} session=${binding.sessionId}: could not read its card`,
              sanitizeDispatchError(error),
            );
            return true;
          }
          try {
            const session = await this.#controller.getSession(binding.sessionId);
            if (session?.thread.getId() !== binding.threadId) return false;
            return sessionHoldsWork(session);
          } catch {
            return false;
          }
        },
        onRevoked: binding =>
          console.info(
            `Factory stale-binding sweep revoked binding card=${binding.workItemId} session=${binding.sessionId} role=${binding.role}`,
          ),
      });
      if (revoked > 0) console.info(`Factory stale-binding sweep revoked ${revoked} binding(s)`);
    } catch (error) {
      console.error('Factory stale-binding sweep failed', sanitizeDispatchError(error));
    }
  }

  /** Whether the binding's card sits in a working phase that the binding's role runs. */
  async #worksOpenCard(binding: FactoryRunBindingRecord): Promise<boolean> {
    const item = await this.#storage.get({ orgId: binding.orgId, id: binding.workItemId });
    if (!item || item.stages.length !== 1) return false;
    const phase = (await this.#boards.load(binding)).get(boardForWorkItem(item))?.phases[item.stages[0]!];
    return phase?.kind === 'working' && phase.runner.context === binding.role;
  }

  /**
   * Whether a run is still live on a binding whose durable session is gone: running here on
   * the binding's thread, or heartbeating on another dispatcher under this exact binding.
   * Reads the shared ledger only, never a session's legacy thread settings.
   */
  async #orphanStillRuns(binding: FactoryRunBindingRecord, now: Date): Promise<boolean> {
    if (this.#controller.listActiveThreadRuns().some(active => active.threadId === binding.threadId)) return true;
    const session = await this.#controller.getSession(binding.sessionId);
    if (session?.thread.getId() === binding.threadId && session.run.isRunning()) return true;
    if (!this.#openRuns) return false;
    return (await this.#openRuns.listByThread(binding.threadId)).some(
      run =>
        run.bindingId === binding.id &&
        run.orgId === binding.orgId &&
        run.factoryProjectId === binding.factoryProjectId &&
        isOpenRunLiveElsewhere(run, this.#ownerId, now.getTime()),
    );
  }

  #track(pool: Set<Promise<void>>, dispatch: Promise<void>): Promise<void> {
    pool.add(dispatch);
    void dispatch
      .catch(() => {})
      .then(() => {
        pool.delete(dispatch);
        // A settled dispatch frees capacity and may have queued a retry.
        if (pool !== this.#backgroundInFlight) this.wake();
      });
    return dispatch;
  }

  async #dispatchDecision(record: FactoryDeferredDecisionRecord, now: Date): Promise<void> {
    let executionCompleted = false;
    try {
      const decision = validateFactoryRuleDecision(record.decision, record.causalChain.length);
      if (decision.type === 'reject') throw new Error('Deferred Factory decisions cannot reject.');
      // Only a board another host stored can queue it. Refused before the approval gate: an
      // approval would start nothing either.
      if (
        decision.type === 'invokeSkill' &&
        decision.agentId !== undefined &&
        decision.agentId !== FACTORY_AGENT_ID &&
        !(this.#preparePhaseKickoff && this.#executePhaseKickoff)
      ) {
        throw new FactoryDispatchError(
          'unsupported_agent',
          `This phase runs on agent '${decision.agentId}', and Factory runs only '${FACTORY_AGENT_ID}'.`,
        );
      }
      if (await this.#needsApproval(record, decision)) {
        const proposed = await this.#storage.proposeDeferredDecision(leaseIdentity(record, this.#ownerId), new Date());
        if (!proposed) throw new Error('Factory decision lease was lost before approval could be requested.');
        return;
      }
      await this.#supersedeProposals(record, decision);
      // A first claim cannot have delivered its kickoff yet, so it may say `queued` right
      // away. A re-claim may find the run already going; it says `queued` only once the
      // replay guard proves the kickoff never landed.
      if (record.attempts <= 1) await this.#reviewQueuedOnce(record, decision);
      await this.#withLease(
        async leaseExpiresAt =>
          this.#storage.renewDeferredDecisionLease(leaseIdentity(record, this.#ownerId), leaseExpiresAt),
        async () => this.#executeDecision(record, decision, now),
      );
      executionCompleted = true;
      const completed = await this.#storage.completeDeferredDecision(leaseIdentity(record, this.#ownerId), new Date());
      if (!completed) throw new Error('Factory decision lease was lost before completion.');
      // Only an attempt that saw the run end may say it finished: the one that watched
      // it, or a re-claim that found the landed run already over (its worker was lost).
      if (this.#reviewWatched.has(record) || this.#reviewReplayed.has(record)) {
        await this.#reviewStatus(record, decision, {
          phase: 'completed',
          endedAt: new Date(),
          ...(this.#reviewReplayed.has(record) ? { replayed: true } : {}),
        });
      }
    } catch (error) {
      // A resume reserved for a lost run that will not be retried ends there, aborted: a run end
      // the session reports later then cannot record it as the run that completed.
      const resume = this.#reservedResumes.get(record);
      this.#reservedResumes.delete(record);
      if (error instanceof FactoryDecisionSuperseded) {
        if (resume) await this.#endReservedResume(resume);
        await this.#storage.supersedeLeasedDecision(leaseIdentity(record, this.#ownerId), new Date());
        await this.#reviewStatus(record, record.decision, { phase: 'cancelled', endedAt: new Date() });
        return;
      }
      if (error instanceof FactoryDecisionPostponed) {
        await this.#storage.postponeDeferredDecision(
          leaseIdentity(record, this.#ownerId),
          error.availableAt ?? new Date(now.getTime() + POSTPONE_MS),
          new Date(),
        );
        return;
      }
      const failureCode = factoryDispatchFailureCode(error);
      const refused = error instanceof FactoryRuleRejectedError && error.settled;
      // A phase run's card decides whether it runs again; the row is written from its answer.
      const verdict = await this.#reportRunFailed(record, error, failureCode, refused);
      const terminal = verdict ? !('retryAt' in verdict) : refused || isTerminalFailure(record.attempts, failureCode);
      if (resume && terminal) await this.#endReservedResume(resume);
      const failed = await this.#storage.failDeferredDecision({
        ...leaseIdentity(record, this.#ownerId),
        now: new Date(),
        availableAt: verdict && 'retryAt' in verdict ? verdict.retryAt : retryAt(now, record.attempts),
        lastError: sanitizeDispatchError(error),
        failureCode,
        terminal,
        advanceDeliveryGeneration: !executionCompleted,
      });
      if (terminal && failed) await this.#supersedeFailureOnSettledCard(failed);
      // A re-claim that failed before proving its kickoff never landed may be racing
      // an earlier attempt's live run; only a terminal failure may speak over it.
      if (terminal || this.#reviewQueued.has(record)) {
        await this.#reviewStatus(failed ?? record, record.decision, {
          phase: terminal ? 'failed' : 'retrying',
          endedAt: new Date(),
          reason: publicFailureReason(failureCode, error),
          session: this.#reviewSessions.get(record),
        });
      }
    }
  }

  /**
   * Tells the board engine that an attempt at running a card's phase failed, and answers whether
   * the engine runs it again; no answer leaves that to the dispatcher's own policy. A run that ended
   * without completing its phase isn't told again: the engine heard that end as a probe.
   */
  async #reportRunFailed(
    record: FactoryDeferredDecisionRecord,
    error: unknown,
    failureCode: FactoryDispatchFailureCode,
    terminal: boolean,
  ): Promise<FactoryRunRetry | undefined> {
    const run = invokedSkill(record.decision);
    if (!this.#boardEngine.runFailed || !run || !record.workItemId || failureCode === 'run_incomplete') return;
    try {
      // The card moved on while the attempt failed: the failure is the old phase's, and a phase the same
      // role works must not be charged with it.
      if (await this.#decisionOvertaken(record, run.role)) return;
      // An attempt whose lease another worker took over isn't this worker's to report: that
      // worker runs the next attempt, and the card must not be charged with this one.
      const leaseExpiresAt = new Date(Date.now() + LEASE_MS);
      if (!(await this.#storage.renewDeferredDecisionLease(leaseIdentity(record, this.#ownerId), leaseExpiresAt)))
        return;
      return (
        (await this.#boardEngine.runFailed(
          {
            orgId: record.orgId,
            factoryProjectId: record.factoryProjectId,
            workItemId: record.workItemId,
            role: run.role,
          },
          {
            // A rule's settled refusal names why; one a retry may get past (a lost race) is a failure like any other.
            code: terminal && error instanceof FactoryRuleRejectedError ? error.code : failureCode,
            attempt: record.attempts,
            terminal,
            decisionId: record.id,
            runKey: String(record.decision.idempotencyKey),
          },
        )) ?? undefined
      );
    } catch (reportError) {
      console.error(
        `Factory could not tell the board engine that decision ${record.id} failed`,
        sanitizeDispatchError(reportError),
      );
      return undefined;
    }
  }

  /**
   * The ping for a phase run the board runs once more because the last one ended without the
   * phase's outcome (the card's board run is probing); none for any other run.
   */
  async #noOutcomePing(
    scope: Pick<FactoryPendingStartRecord, 'orgId' | 'factoryProjectId'>,
    workItemId: string | null | undefined,
  ): Promise<string | undefined> {
    if (!workItemId || (await this.#boardEngine.describe?.({ workItemId }))?.state !== 'probing') return undefined;
    const item = await this.#storage.get({ orgId: scope.orgId, id: workItemId });
    const stage = item?.stages.length === 1 ? item.stages[0] : undefined;
    if (!item || !stage) return undefined;
    const phase = (await this.#boards.load(scope)).get(boardForWorkItem(item))?.phases[stage];
    return noOutcomePing(phase?.kind === 'working' ? phase.exitTool?.id : undefined);
  }

  /**
   * Tells the board engine that an attempt at a phase kickoff failed, and answers whether the engine
   * runs it again. The kickoff's key names the run, as it does for the card's board run.
   */
  async #reportKickoffFailed(
    seat: FactoryCardSeat,
    record: FactoryPendingStartRecord,
    failureCode: FactoryDispatchFailureCode,
  ): Promise<FactoryRunRetry | undefined> {
    if (!this.#boardEngine.runFailed || failureCode === 'run_incomplete') return undefined;
    try {
      // A kickoff another worker took over is that worker's to report.
      const leaseExpiresAt = new Date(Date.now() + LEASE_MS);
      if (!(await this.#storage.renewPendingStartLease(leaseIdentity(record, this.#ownerId), leaseExpiresAt))) return;
      return (
        (await this.#boardEngine.runFailed(seat, {
          code: failureCode,
          attempt: record.attempts,
          terminal: false,
          decisionId: record.kickoffKey,
          runKey: record.kickoffKey,
        })) ?? undefined
      );
    } catch (reportError) {
      console.error(
        `Factory could not tell the board engine that kickoff ${record.kickoffKey} failed`,
        sanitizeDispatchError(reportError),
      );
      return undefined;
    }
  }

  async #endReservedResume(kickoffId: string): Promise<void> {
    try {
      await this.#openRuns?.end(kickoffId, { reason: 'aborted', endedAt: Date.now() });
    } catch (error) {
      console.warn(`[factory] could not end the abandoned resume ${kickoffId}:`, error);
    }
  }

  /**
   * An earlier attempt's kickoff already landed, so this attempt only has to
   * see that run end before a review's status can be finalized. The open-run
   * wait covers runs in the ledger; a run that landed but died before
   * registering there can still be live in this process, so wait it out too.
   * Without a verdict the review never happened, so the decision fails and runs again.
   */
  async #replayLanded(
    record: FactoryDeferredDecisionRecord,
    decision: unknown,
    session: Pick<DispatcherSession, 'subscribe' | 'respondToToolSuspension'>,
    binding: FactoryRunBindingRecord,
    runStillActive: () => boolean,
  ): Promise<void> {
    if (!(await this.#isReviewRun(record, decision))) return;
    if (runStillActive()) {
      const run = watchRun(session, {
        timeoutMs: this.#skillCompletionObservationTimeoutMs,
        label: 'Factory skill run',
        runStillActive,
      });
      try {
        if (runStillActive()) await run.wait();
      } finally {
        run.close();
      }
    }
    // The verdict's tool result can persist after agent_end.
    await this.#reconcileRunBinding?.(binding);
    const { role } = decision as { role: string };
    if (!(await this.#reviewedSince(record, decision)) && !(await this.#roleSuperseded(record, role))) {
      if (await this.#runStopRequested(record.orgId, binding.id)) throw new FactoryRunStopped();
      // The landed run is over, so a retry may speak over its status.
      this.#reviewQueued.add(record);
      // Always retryable: whether this wait or an earlier one saw the run end must not decide it.
      // The retry sends a new kickoff and counts toward the usual attempt limit.
      throw new FactoryDispatchError(
        'session_unavailable',
        'Factory review run was lost or ended before recording a verdict.',
      );
    }
    this.#reviewReplayed.add(record);
  }

  /**
   * Holds the goal a phase's run pursues on the session's thread, and names it on the card so
   * leaving the phase ends it. Keyed on the decision: a retry finds the goal already held.
   */
  async #setPhaseGoal(
    record: FactoryDeferredDecisionRecord,
    goal: { objective: string; maxRuns?: number },
    session: BoundDispatcherSession,
    binding: FactoryRunBindingRecord,
  ): Promise<GoalObjectiveRecord> {
    // The phase this run is for, read before the goal exists (the kickoff was checked against it):
    // reading it afterwards could stamp the phase the card moved to meanwhile.
    const item = record.workItemId ? await this.#storage.get({ orgId: record.orgId, id: record.workItemId }) : null;
    const phaseKey = item?.stages.length === 1 ? item.stages[0] : undefined;
    const objective = await startPhaseGoal(session.machinery.getAgent(), {
      threadId: binding.threadId,
      resourceId: binding.resourceId,
      goalId: record.id,
      objective: goal.objective,
      maxRuns: goal.maxRuns,
      // Factory has no judge setting of its own: the session's model judges its goal.
      judgeModelId: session.model.get() || undefined,
    });
    if (!objective) {
      throw new FactoryDispatchError('run_configuration_invalid', 'The Factory session has no storage to hold a goal.');
    }
    if (!item || !phaseKey) return objective;
    const stamp = {
      phaseKey,
      boardKey: boardForWorkItem(item),
      goalId: record.id,
      threadId: binding.threadId,
      sessionId: binding.sessionId,
    };
    if (phaseGoalOf(item.metadata)?.goalId !== record.id) {
      await this.#storage.update({
        orgId: record.orgId,
        id: item.id,
        userId: 'factory',
        patch: { metadata: { [PHASE_GOAL_METADATA_KEY]: stamp } },
      });
    }
    // A move that committed before the stamp landed found no goal to end: end it here instead. A
    // same-named phase on another board is a different phase, so the board counts as a move too.
    const after = await this.#storage.get({ orgId: record.orgId, id: item.id });
    if (after?.stages.length !== 1 || after.stages[0] !== phaseKey || boardForWorkItem(after) !== stamp.boardKey) {
      await endPhaseGoal(stamp, { agentFor: async () => session.machinery.getAgent(), store: async () => undefined });
      throw new FactoryDecisionSuperseded();
    }
    return objective;
  }

  /**
   * Shows the goal in the thread once its run has the kickoff. A goal whose reminder never landed
   * is paused rather than left judging a run nobody was told about; the retry resumes it.
   */
  async #remindPhaseGoal(
    record: FactoryDeferredDecisionRecord,
    goal: GoalObjectiveRecord,
    session: BoundDispatcherSession,
    binding: FactoryRunBindingRecord,
    requestContext: RequestContext,
  ): Promise<void> {
    const reminderId = `${record.id}:goal`;
    if ((await session.thread.listActiveMessages()).some(message => message.id === reminderId)) return;
    const agent = session.machinery.getAgent();
    if (goal.status === 'paused') await agent.updateObjectiveOptions({ threadId: binding.threadId, status: 'active' });
    try {
      const settled = await session.sendSignal(
        {
          id: reminderId,
          type: 'system-reminder',
          contents: goal.objective,
          attributes: { type: 'goal' },
          metadata: { goalId: goal.id, goalMaxTurns: goal.maxRuns, judgeModelId: goal.judgeModelId },
        },
        { requestContext, requireDelivery: true },
      ).accepted;
      if (settled.action !== 'wake' && settled.action !== 'deliver') {
        throw new FactoryDispatchError(
          'notification_delivery_failed',
          `Factory goal reminder did not reach the agent (${String(settled.action)}).`,
        );
      }
    } catch (error) {
      await agent.updateObjectiveOptions({ threadId: binding.threadId, status: 'paused' });
      throw error;
    }
  }

  /** A retried decision whose kickoff already landed: make sure its goal is held and shown. */
  async #startPhaseGoal(
    record: FactoryDeferredDecisionRecord,
    goal: { objective: string; maxRuns?: number },
    session: BoundDispatcherSession,
    binding: FactoryRunBindingRecord,
    requestContext: RequestContext,
  ): Promise<void> {
    const objective = await this.#setPhaseGoal(record, goal, session, binding);
    await this.#remindPhaseGoal(record, objective, session, binding, requestContext);
  }

  /**
   * A pull request review run: the only runs that keep a status comment on the pull request. A
   * review-seat run of the skill the card's board self-reviews with checks the builder's own work
   * and reviews no pull request, even on a card that carries one.
   */
  async #isReviewRun(record: FactoryDeferredDecisionRecord, decision: unknown): Promise<boolean> {
    const run = reviewSeatSkill(decision);
    if (!run) return false;
    const item = record.workItemId ? await this.#storage.get({ orgId: record.orgId, id: record.workItemId }) : null;
    if (!item) return true;
    const board = (await this.#boards.load(record)).get(boardForWorkItem(item));
    const selfReview = selfReviewPhase(board);
    const phase = selfReview === undefined ? undefined : board?.phases[selfReview];
    return phase?.kind !== 'working' || phase.runner.skill !== run.skillName;
  }

  /**
   * When a re-entered review's head was already reviewed while this decision waited for the
   * pass in flight: that pass read the pushed commit, so its verdict is the one this decision
   * was queued to produce. A verdict from before the decision does not count, so a person
   * asking for another pass on the same commit still gets one.
   */
  async #headReviewedSince(record: FactoryDeferredDecisionRecord, decision: unknown): Promise<Date | undefined> {
    if ((decision as { resume?: unknown }).resume !== true) return undefined;
    if (!(await this.#isReviewRun(record, decision))) return undefined;
    const reviewed = await this.#reviewedSince(record, decision);
    return reviewed?.onHead ? reviewed.at : undefined;
  }

  /**
   * The verdict recorded since this decision was queued, unless it is for another commit than the
   * card's head. `onHead` is false when the card names no head to compare it with.
   */
  async #reviewedSince(
    record: FactoryDeferredDecisionRecord,
    decision: unknown,
  ): Promise<{ at: Date; onHead: boolean } | undefined> {
    if (!record.workItemId) return undefined;
    const item = await this.#storage.get({ orgId: record.orgId, id: record.workItemId });
    if (!item) return undefined;
    // Only a pass of this decision's skill on the pull request it reviews covers it: a self-review
    // of the same commit, or a review of another change request, never does.
    const skill = reviewSeatSkill(decision)?.skillName;
    const board = (await this.#boards.load(record)).get(boardForWorkItem(item));
    const phases = Object.entries(board?.phases ?? {})
      .filter(([, phase]) => phase.kind === 'working' && phase.runner.skill === skill)
      .map(([key]) => key);
    const head = item.metadata?.pullRequestHeadSha;
    const review = changeRequestReview(
      item.metadata,
      reviewedChangeRequest({ ...item, source: workItemSource(item.externalSource) }),
      phases,
    );
    if (review?.at === undefined) return undefined;
    const onHead = typeof head === 'string';
    if (onHead && head.toLowerCase() !== review.headSha?.toLowerCase()) return undefined;
    const at = new Date(review.at);
    return at.getTime() >= record.createdAt.getTime() ? { at, onHead } : undefined;
  }

  async #reviewQueuedOnce(record: FactoryDeferredDecisionRecord, decision: unknown): Promise<void> {
    if (this.#reviewQueued.has(record)) return;
    this.#reviewQueued.add(record);
    await this.#reviewStatus(record, decision, { phase: 'queued' });
  }

  /** Best-effort: a status comment is never worth failing or delaying the review it describes. */
  async #reviewStatus(
    record: FactoryDeferredDecisionRecord,
    decision: unknown,
    step: Pick<FactoryReviewStatusEvent, 'phase' | 'startedAt' | 'endedAt' | 'reason' | 'session'>,
  ): Promise<void> {
    const report = this.#reportReviewStatus;
    if (!report || !record.workItemId) return;
    try {
      if (!(await this.#isReviewRun(record, decision))) return;
    } catch (error) {
      console.warn('Factory review status update failed', sanitizeDispatchError(error));
      return;
    }
    const event: FactoryReviewStatusEvent = {
      orgId: record.orgId,
      factoryProjectId: record.factoryProjectId,
      workItemId: record.workItemId,
      run: record.id,
      requestedAt: record.createdAt,
      generation: record.deliveryGeneration,
      attempt: record.attempts,
      ...step,
    };
    const session = step.session ?? this.#reviewSessions.get(record);
    if (session) event.session = session;
    // Writes for one run go out in order even when the run stops waiting on a
    // slow one, so an earlier step can never land on top of a later one.
    const run = this.#reviewStatusRuns.get(record.id) ?? {
      tail: Promise.resolve(),
      issued: 0,
      landed: 0,
      latest: event,
    };
    this.#reviewStatusRuns.set(record.id, run);
    const previous = run.tail;
    const seq = ++run.issued;
    run.latest = event;
    const send = (next: FactoryReviewStatusEvent) =>
      report(next).catch(error => {
        console.warn('Factory review status update failed', sanitizeDispatchError(error));
      });
    // A write that never settles holds the next one back for one timeout, not forever.
    let waited: ReturnType<typeof setTimeout> | undefined;
    const turn = Promise.race([
      previous,
      new Promise<void>(resolve => {
        waited = setTimeout(resolve, REVIEW_STATUS_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(waited));
    const delivered = turn.then(async () => {
      await send(event);
      // This write outlived its wait and a newer one landed first: it may have
      // put an older step back on the comment, so restate the newest one.
      if (run.landed > seq) await send(run.latest);
      run.landed = Math.max(run.landed, seq);
    });
    run.tail = delivered;
    void delivered.then(() => {
      if (run.tail === delivered && run.landed >= run.issued && this.#reviewStatusRuns.get(record.id) === run) {
        this.#reviewStatusRuns.delete(record.id);
      }
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<'timeout'>(resolve => {
      timer = setTimeout(() => resolve('timeout'), REVIEW_STATUS_TIMEOUT_MS);
    });
    try {
      if ((await Promise.race([delivered, timedOut])) === 'timeout') {
        console.warn(`Factory review status update (${step.phase}) still pending; continuing the run without it`);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** Terminal cleanup ran before this failure landed, so it never saw this row. */
  async #supersedeFailureOnSettledCard(record: FactoryDeferredDecisionRecord): Promise<void> {
    if (!record.workItemId) return;
    try {
      const item = await this.#storage.get({ orgId: record.orgId, id: record.workItemId });
      if (!item || workItemPhaseSemantics(await this.#boards.load(record), item)?.kind !== 'terminal') return;
      await this.#storage.supersedeDecisionsForWorkItem({
        orgId: record.orgId,
        factoryProjectId: record.factoryProjectId,
        workItemId: record.workItemId,
        supersededAt: new Date(),
      });
    } catch (error) {
      // Best-effort: the row stays failed until someone clears it from the card.
      console.error('Factory settled-card supersede failed', sanitizeDispatchError(error));
    }
  }

  /**
   * A proposal is a question: "should this run start?" Once that run is
   * starting anyway — because a person approved a later copy, or armed the item
   * — the question has been answered and the card must stop asking it. Left
   * alone the badge outlives the work it describes, and the one affordance that
   * means "the loop is stopped, answer this" cries wolf.
   */
  async #supersedeProposals(record: FactoryDeferredDecisionRecord, decision: FactoryCommitDecision): Promise<void> {
    if (decision.type !== 'invokeSkill' || !record.workItemId) return;
    try {
      await this.#storage.supersedeDecisionsForWorkItem({
        orgId: record.orgId,
        factoryProjectId: record.factoryProjectId,
        workItemId: record.workItemId,
        role: decision.role,
        supersededAt: new Date(),
      });
    } catch (error) {
      // Best-effort: a stale badge is not worth failing the run it describes.
      console.error('Factory proposal supersede failed', sanitizeDispatchError(error));
    }
  }

  // Effects a person owns: starting a run (compute + code execution), and an
  // external event pulling a card back into a working lane. The board decides
  // which of them start on their own: a phase with `autoStart` (and a card its
  // `autoStartWhen` matches). Anything else waits for a person.
  async #needsApproval(record: FactoryDeferredDecisionRecord, decision: FactoryCommitDecision): Promise<boolean> {
    if (record.approvedAt !== null) return false;
    const boards = await this.#boards.load(record);
    if (!requestsConsent(boards, record, decision)) return false;
    const item = record.workItemId ? await this.#storage.get({ orgId: record.orgId, id: record.workItemId }) : null;
    if (!item) return true;
    // Once someone starts a card, the runs that carry it to review are that same request continuing.
    if (item.autonomyArmedAt != null) return false;
    return !startsInAutoPhase(boards, item, decision);
  }

  async #executeDecision(
    record: FactoryDeferredDecisionRecord,
    decision: FactoryCommitDecision,
    now: Date,
  ): Promise<void> {
    const nextChain: FactoryRuleCausalEntry[] = [
      ...(record.causalChain as FactoryRuleCausalEntry[]),
      { ingressId: record.idempotencyKey, decisionType: decision.type },
    ];
    if (nextChain.length > MAX_FACTORY_RULE_CAUSAL_DEPTH) throw new Error('Factory rule causal depth exceeded.');

    switch (decision.type) {
      case 'transition': {
        if (decision.event) await this.#routeEvent(record, decision.event, nextChain, decision);
        else await this.#applyTransition(record, decision, nextChain);
        return;
      }
      case 'routeEvent': {
        if (isUpdateEvent(decision.event.type)) {
          const combined = await this.#foldUpdates(record, decision, now);
          if (combined) await this.#routeEvent(record, combined, nextChain);
          return;
        }
        await this.#routeEvent(record, decision.event, nextChain);
        return;
      }
      case 'upsertLinkedWorkItem': {
        await this.#upsertLinkedItem(record, decision, nextChain);
        return;
      }
      case 'invokeSkill': {
        // A retry for a role the card has already been handed past cannot win:
        // no seat can be minted for it, and the work it was for is done.
        // Checked before a seat is prepared: a stale run must not mint one for a role the card left.
        if (
          (await this.#roleSuperseded(record, decision.role)) ||
          (await this.#decisionOvertaken(record, decision.role))
        ) {
          throw new FactoryDecisionSuperseded();
        }
        if (decision.agentId !== undefined && decision.agentId !== FACTORY_AGENT_ID && this.#preparePhaseKickoff) {
          await this.#preparePhaseKickoff({ record, decision });
          this.wake();
          return;
        }
        const binding = await this.#requireOrPrepareBinding(record, decision.role);
        await this.#withBindingSkillRun(binding.id, async () => {
          const item = record.workItemId
            ? await this.#storage.get({ orgId: record.orgId, id: record.workItemId })
            : null;
          // Wake runs build the Factory workspace under the authenticated session owner.
          const startedBy = item?.sessions[binding.role]?.startedBy;
          if (!startedBy) throw new Error(`Factory binding ${binding.id} has no authenticated session owner.`);
          await this.#primeCredentials?.({ orgId: record.orgId, userId: startedBy });
          const session = await this.#requireSession(binding, { userId: startedBy, orgId: record.orgId });
          const requestContext = factoryRequestContext({
            session,
            binding,
            userId: startedBy,
            orgId: record.orgId,
          });
          const resolved =
            decision.skillName === undefined
              ? await resolvePromptInvocation(this.#controller, {
                  sessionId: binding.sessionId,
                  prompt: decision.prompt,
                })
              : decision.resume === true
                ? await resolveSkillResumeInvocation(this.#controller, {
                    sessionId: binding.sessionId,
                    name: decision.skillName,
                    arguments: decision.arguments,
                  })
                : await resolveSkillInvocation(this.#controller, {
                    sessionId: binding.sessionId,
                    name: decision.skillName,
                    arguments: decision.arguments,
                  });
          await this.#switchThread(session, binding, { userId: startedBy, orgId: record.orgId });
          this.#reviewSessions.set(record, { sessionId: binding.sessionId, threadId: binding.threadId });
          const kickoffId =
            record.deliveryGeneration === 0 ? record.id : `${record.id}:retry:${record.deliveryGeneration}`;
          let deliveryId = kickoffId;
          let resumeContents = RESUME_INTERRUPTED_RUN;
          // This worker took over a run that died with its worker, rather than resuming one that ended.
          let takenOver = false;
          const kickoffLanded = async () =>
            (await session.thread.listActiveMessages()).some(message => message.id === deliveryId);
          const kickoffStale = async () =>
            (await this.#roleSuperseded(record, decision.role)) ||
            (await this.#findBinding(record, decision.role))?.id !== binding.id ||
            (await this.#decisionOvertaken(record, decision.role));
          const runStillActive = () =>
            this.#controller.listActiveThreadRuns().some(active => active.threadId === binding.threadId);
          await this.#waitForOpenRun(session, binding, 'Factory skill run', decision.startsAfterOwnMove === true);
          if (await this.#roleSuperseded(record, decision.role)) throw new FactoryDecisionSuperseded();
          const activeBinding = await this.#requireBinding(record, decision.role);
          if (activeBinding.id !== binding.id) {
            throw new FactoryDispatchError(
              'session_unavailable',
              `Factory binding ${binding.id} changed while waiting for its open run to end.`,
            );
          }
          // A landed kickoff whose run died with its worker resumes here instead of being taken as
          // done. Any delivery of this decision counts: a retry after a failed continuation resumes too.
          const deliveryLanded = async () =>
            (await session.thread.listActiveMessages()).some(
              message =>
                message.id === record.id ||
                message.id.startsWith(`${record.id}:retry:`) ||
                message.id.startsWith(`${record.id}:resume:`),
            );
          const interrupted =
            (await deliveryLanded()) &&
            // A review whose verdict for this head exists is done, even if its run died before its end.
            !(await this.#headReviewedSince(record, decision))
              ? await this.#interruptedRuns(session, binding, record.id, runStillActive)
              : [];
          if (this.#openRuns && interrupted.length > 0 && !(await kickoffStale())) {
            if (await this.#runStopRequested(record.orgId, binding.id)) throw new FactoryRunStopped();
            const resumeId = `${kickoffId}:resume:${record.attempts}`;
            const tookOver = await takeOverInterruptedSessionRuns(session, {
              audit: this.#audit,
              openRuns: this.#openRuns,
              lost: interrupted,
              resumeKickoffId: resumeId,
              ownerId: this.#ownerId,
            });
            // Refused, nothing changed: the run came back, ended, or another worker took it over.
            // The next claim reads the ledger again and waits on, replays or resumes it.
            if (!tookOver) throw new FactoryDecisionPostponed();
            deliveryId = resumeId;
            takenOver = true;
            this.#reservedResumes.set(record, resumeId);
          } else {
            // A continuation that landed stands for the kickoff it resumed; nothing interrupted it,
            // so its run ended and it is what a replay settles from.
            const resumed = (await session.thread.listActiveMessages()).filter(message =>
              message.id.startsWith(`${kickoffId}:resume:`),
            );
            if (resumed.length > 0) deliveryId = resumed.at(-1)!.id;
            // The board started this phase again after a run of it ended in error or unfinished: the
            // session continues that run's work rather than starting the phase over.
            else if (
              this.#boardEngine.runFailed &&
              record.attempts > 1 &&
              !(await kickoffLanded()) &&
              (await deliveryLanded()) &&
              !(await this.#headReviewedSince(record, decision))
            ) {
              deliveryId = `${kickoffId}:resume:${record.attempts}`;
              resumeContents = (await this.#noOutcomePing(record, record.workItemId)) ?? RESUME_FAILED_RUN;
            }
          }
          if (await kickoffLanded()) {
            if (decision.goal) await this.#startPhaseGoal(record, decision.goal, session, binding, requestContext);
            return this.#replayLanded(record, decision, session, binding, runStillActive);
          }
          if (await kickoffStale()) throw new FactoryDecisionSuperseded();
          const resuming = deliveryId !== kickoffId;
          const coveredAt = resuming ? null : await this.#headReviewedSince(record, decision);
          if (coveredAt) {
            // The verdict this pass was queued for exists; its status reports that verdict, not a cancelled run.
            await this.#reviewStatus(record, decision, {
              phase: 'completed',
              startedAt: record.createdAt,
              endedAt: coveredAt,
            });
            return;
          }
          // Only once a run is going to start: a replay of a kickoff that already landed starts none,
          // and the hook must not report one (an alert thread would show a run that isn't there).
          if (item && this.#beforeSkillRun) {
            await this.#beforeSkillRun({ item, binding, session }).catch(error => {
              console.warn('[factory] beforeSkillRun failed', {
                workItemId: item.id,
                error: error instanceof Error ? error.message : String(error),
              });
            });
          }
          // Safe under the replay guard above: it matches deliveryId, never prompt content.
          // Re-read: the description may have been edited while the open run drained.
          const current = record.workItemId
            ? await this.#storage.get({ orgId: record.orgId, id: record.workItemId })
            : null;
          const kickoffContents = resuming
            ? resumeContents
            : withWorkItemDescription(resolved.contents, current?.description);
          // A skill kickoff is system-generated, not something the human typed: send it
          // as a typed `skill` signal so the model sees `<skill name="…">` and traces
          // record the skill name. Plain-prompt kickoffs stay user messages.
          const kickoffSignal = resuming
            ? { type: 'reactive' as const, tagName: 'system-reminder' }
            : resolved.skillName !== undefined
              ? {
                  type: 'reactive' as const,
                  tagName: 'skill',
                  attributes: { name: resolved.skillName },
                }
              : { type: 'user' as const, tagName: 'user' };
          // The description read is async storage I/O; the card can move while it runs.
          if (await kickoffLanded()) {
            if (decision.goal) await this.#startPhaseGoal(record, decision.goal, session, binding, requestContext);
            return this.#replayLanded(record, decision, session, binding, runStillActive);
          }
          if (await kickoffStale()) throw new FactoryDecisionSuperseded();
          if (!resuming) await this.#reviewQueuedOnce(record, decision);
          if (decision.cancelInFlight && session.stream.isActive()) session.abort();
          const precedingMessage = resuming ? undefined : decision.precedingMessage;
          if (precedingMessage) {
            await awaitNotification(() =>
              session.sendNotificationSignal(
                {
                  source: 'factory',
                  kind: 'stage-transition',
                  summary: precedingMessage,
                  priority: 'medium',
                  payload: { message: precedingMessage },
                  sourceId: `${record.id}:stage-transition`,
                  dedupeKey: `${record.idempotencyKey}:stage-transition`,
                },
                {
                  ifActive: { behavior: 'deliver' },
                  ifIdle: { behavior: 'persist' },
                  requestContext,
                },
              ),
            );
            if (await kickoffStale()) throw new FactoryDecisionSuperseded();
          }
          // Held before the kickoff lands, so the goal judge sees the objective from the run's first turn.
          const goal = decision.goal ? await this.#setPhaseGoal(record, decision.goal, session, binding) : undefined;
          // The run's own verdict, not the delivery's. A signal can reach the
          // agent perfectly and the run still die on a provider error or be
          // cancelled mid-flight; without this the decision reports success and
          // the break is invisible on the card.
          const since = new Date();
          const runItem = record.workItemId
            ? await this.#storage.get({ orgId: record.orgId, id: record.workItemId })
            : null;
          const boards = runItem ? await this.#boards.load(record) : null;
          const stage = runItem?.stages.length === 1 ? runItem.stages[0] : undefined;
          const phase = stage && runItem ? boards?.get(boardForWorkItem(runItem))?.phases[stage] : undefined;
          const workingRevision =
            phase?.kind === 'working' &&
            (phase.runner.goal || phase.exitTool) &&
            phase.runner.context === decision.role &&
            phase.runner.skill === decision.skillName
              ? runItem!.revision
              : null;
          const existingLinkedReviewIds = new Set(
            workingRevision === null || !runItem
              ? []
              : (await this.#storage.listLinked({ item: runItem, limit: 100 })).map(card => card.id),
          );
          const stopRequested = () => this.#runStopRequested(record.orgId, binding.id);
          const run = watchRun(session, {
            timeoutMs: this.#skillCompletionObservationTimeoutMs,
            autoApprovedTool: await this.#autoApprovedExitTool(record),
            autoApproving: this.#autoApproving,
            requestContext,
            onAgentEnd: () => this.#roleSuperseded(record, decision.role),
            label: 'Factory skill run',
            runStillActive,
            storedRunEnd: async () => {
              // The run's end and its owner's heartbeat sit on one row, so a single read sees
              // either the end or the run still live; no end can land between two reads.
              const stored = await this.#openRuns?.get(deliveryId);
              if (stored?.end) return stored.end.reason;
              return stored && isOpenRunLiveElsewhere(stored.run, this.#ownerId) ? 'running' : undefined;
            },
            stopRequested,
          });

          // A continuation that will not be sent leaves its reservation stale, so whichever worker
          // retries the decision takes the run over again instead of waiting out its heartbeat.
          const releaseResume = async () => {
            if (takenOver) await this.#openRuns?.heartbeat(deliveryId, this.#ownerId, 0);
          };
          const sendKickoff = async () => {
            // A stop asked for while this worker took the lost run over is not undone by the resume. A
            // run the board starts again after it ended is a new run, which a stop of none holds back.
            if (takenOver && (await stopRequested())) throw new FactoryRunStopped();
            await this.#storage.clearRunBindingStopRequest({ orgId: record.orgId, bindingId: binding.id });
            const result = session.sendSignal(
              {
                id: deliveryId,
                ...kickoffSignal,
                contents: kickoffContents,
                // Read off the run that takes it, so its end is reported as a stage's and not a wake's.
                metadata: { [FACTORY_KICKOFF_METADATA_KEY]: kickoffId },
              },
              // Without `requireDelivery` the session resolves `accepted` on the
              // next tick and swallows wake failures, so a kickoff that never
              // reached the agent would be marked succeeded and the thread would
              // stay empty forever.
              { requestContext, requireDelivery: true },
            );
            const settled = await result.accepted;
            if (settled.action !== 'wake' && settled.action !== 'deliver') {
              // A named non-delivery action proves no run began and is safe to
              // retry. An absent action did not confirm either outcome, so a new
              // delivery generation could duplicate work.
              if (settled.action) await releaseResume();
              throw new FactoryDispatchError(
                settled.action ? 'notification_delivery_failed' : 'skill_delivery_ambiguous',
                `Factory skill invocation signal did not reach the agent (${String(settled.action)}).`,
              );
            }
            return settled;
          };

          try {
            let settled = await sendKickoff();
            while (settled.action === 'deliver') {
              // `deliver` means the signal was queued onto a run that was already
              // in flight. If that run ends before draining its queue the prompt
              // is dropped silently: no turn starts, no error surfaces, and the
              // decision reports success while the card sits in its new stage with
              // nobody working. Signals persist under their generation-scoped id
              // (the same identity the replay guard above reads), so confirm the
              // message actually landed in the thread rather than trusting the ack.
              if (await kickoffLanded()) break;

              // Another run can start while the previous run is finishing, so one
              // redelivery is not enough to prove the session is idle. Follow each
              // run boundary until the kickoff either lands on an active run or
              // wakes a new one.
              if (!(await run.wait())) {
                throw new FactoryDispatchError(
                  'run_terminal_event_missing',
                  'Factory skill invocation is waiting on a run whose terminal event was not observed.',
                );
              }
              // The queued copy often surfaces only once the run it was queued
              // onto ends. Resend only when it is still missing, and never once
              // the card has moved on or the seat was handed over or revoked —
              // a stale kickoff would restart a phase that already finished.
              if (await kickoffLanded()) break;
              if (await kickoffStale()) throw new FactoryDecisionSuperseded();
              // Stopped while the kickoff was queued: resending would restart what was just stopped.
              if (await stopRequested()) throw new FactoryRunStopped();
              run.arm();
              settled = await sendKickoff();
            }
            this.#reservedResumes.delete(record);
            if (goal) await this.#remindPhaseGoal(record, goal, session, binding, requestContext);
            await this.#recordRunStart(
              session,
              binding,
              deliveryId,
              record.approvedBy ?? undefined,
              run.endReason,
              item?.title,
            );
            this.#reviewWatched.add(record);
            await this.#reviewStatus(record, decision, { phase: 'reviewing', startedAt: since });
            // A landed `deliver` still runs on the in-flight session, so the run's
            // terminal outcome matters as much as a fresh wake's: a run that ends
            // in error after accepting the prompt has still failed this decision.
            try {
              await this.#reportingRunEnd(
                {
                  binding,
                  startedBy,
                  since,
                  attempts: record.attempts,
                  // A role that handed the card on mid-turn: the failure is its successor's, not ours.
                  superseded: async () =>
                    (await run.supersededAtEnd()) ?? (await this.#roleSuperseded(record, decision.role)),
                },
                async () => {
                  await this.#withOpenRunHeartbeat(deliveryId, () => run.settle());
                  if (run.endReason() !== 'complete' || (await run.supersededAtEnd())) return;
                  // A final tool result can persist after agent_end. Read this binding's trailing
                  // results before applying the run's outcome or deciding the unchanged card means
                  // the run did no work.
                  await this.#reconcileRunBinding?.(binding);
                  // The ledger's row names the run for every worker; without a ledger only this
                  // process tells of the end.
                  const ended = { ...binding, runEnd: this.#openRuns ? deliveryId : latestRunEnd(session) };
                  if (await this.#boardEngine.runEnded(ended, this.#boardEngine)) return;
                  if (workingRevision === null) return;
                  const after = await this.#storage.get({ orgId: record.orgId, id: record.workItemId! });
                  if (after && !didPhaseWork(runItem!, after) && !(await kickoffStale())) {
                    const linked = await this.#storage.listLinked({ item: after, limit: 100 });
                    const ownCardHandOff = linked.some(card => {
                      if (
                        card.parentWorkItemId !== after.id ||
                        existingLinkedReviewIds.has(card.id) ||
                        card.externalSource?.integrationId !== 'github' ||
                        card.externalSource.type !== 'pull-request' ||
                        card.stages.length !== 1
                      )
                        return false;
                      const review = boards?.get(boardForWorkItem(card))?.phases[card.stages[0]!];
                      return review?.kind === 'working' && review.runner.context === 'review';
                    });
                    if (ownCardHandOff) return;
                    // Only here is the phase run again, or given up on after its last attempt: the
                    // engine hears of this end once more, with which of the two it is.
                    const runsAgain = !isTerminalFailure(record.attempts, 'run_incomplete');
                    if (await this.#boardEngine.runEnded({ ...ended, runsAgain }, this.#boardEngine)) return;
                    throw new FactoryDispatchError(
                      'run_incomplete',
                      'Factory skill run ended before completing the working phase.',
                    );
                  }
                },
              );
              // Handed on before the turn ended: the run's clean end is the successor's, not
              // a finished review. A move after the turn ended (a merge) keeps the completion.
              if (await run.supersededAtEnd()) {
                this.#reviewWatched.delete(record);
                await this.#reviewStatus(record, decision, { phase: 'cancelled', endedAt: new Date() });
              }
            } catch (error) {
              // Roles share one session. When this role handed the card on
              // mid-turn, the next role's kickoff was delivered onto the same
              // run and the turn never ended for us — its eventual verdict is
              // the successor's to record, not ours. Capture that state when the
              // terminal event arrives so a later hand-on cannot erase our failure.
              const superseded = (await run.supersededAtEnd()) ?? (await this.#roleSuperseded(record, decision.role));
              if (!superseded) throw error;
              this.#reviewWatched.delete(record);
              await this.#reviewStatus(record, decision, { phase: 'cancelled', endedAt: new Date() });
            }
          } finally {
            run.close();
          }
        });
        return;
      }
      case 'sendMessage': {
        const binding = await this.#messageBinding(record, decision);
        // Nobody live on the card means nobody to tell, not a failure to retry.
        if (!binding) return;
        const item = record.workItemId ? await this.#storage.get({ orgId: record.orgId, id: record.workItemId }) : null;
        const startedBy = item?.sessions[binding.role]?.startedBy;
        if (!startedBy) throw new Error(`Factory binding ${binding.id} has no authenticated session owner.`);
        await this.#primeCredentials?.({ orgId: record.orgId, userId: startedBy });
        const session = await this.#requireSession(binding, { userId: startedBy, orgId: record.orgId });
        const requestContext = factoryRequestContext({
          session,
          binding,
          userId: startedBy,
          orgId: record.orgId,
        });
        await awaitNotification(
          () =>
            session.sendNotificationSignal(
              {
                source: 'factory',
                kind: 'rule-message',
                summary: decision.message,
                priority: decision.priority ?? 'high',
                payload: { message: decision.message },
                sourceId: record.id,
                dedupeKey: record.idempotencyKey,
              },
              {
                ifActive: { behavior: 'deliver' },
                ifIdle: { behavior: decision.idleBehavior ?? 'wake' },
                requestContext,
              },
            ),
          // A persist message succeeds by being stored for the idle session;
          // only a message that must wake or reach a live run fails without it.
          decision.idleBehavior !== 'persist',
        );
        return;
      }
      case 'signalActivity': {
        await this.#signalActivity(record, decision);
        return;
      }
      case 'dismissStaleReviews': {
        if (!this.#dismissStaleReviews) throw new Error('GitHub review dismissal is not configured.');
        await this.#dismissStaleReviews(decision);
        return;
      }
      case 'notify': {
        const selected = await this.#requireBinding(record);
        if (
          (await this.#roleSuperseded(record, selected.role)) ||
          (await this.#decisionOvertaken(record, selected.role))
        ) {
          throw new FactoryDecisionSuperseded();
        }
        const binding = await this.#requireOrPrepareBinding(record, selected.role, selected.id);
        // A notification can wake the idle session, so it runs as the session's
        // owner like any other Factory-started run, never as nobody.
        const item = record.workItemId ? await this.#storage.get({ orgId: record.orgId, id: record.workItemId }) : null;
        const startedBy = item?.sessions[binding.role]?.startedBy;
        if (!startedBy) throw new Error(`Factory binding ${binding.id} has no authenticated session owner.`);
        await this.#primeCredentials?.({ orgId: record.orgId, userId: startedBy });
        const session = await this.#requireSession(binding, { userId: startedBy, orgId: record.orgId });
        const requestContext = factoryRequestContext({ session, binding, userId: startedBy, orgId: record.orgId });
        await awaitNotification(() =>
          session.sendNotificationSignal(
            {
              source: 'factory',
              kind: 'rule-notification',
              summary: decision.title,
              payload: { body: decision.body, level: decision.level },
              sourceId: record.id,
              dedupeKey: record.idempotencyKey,
            },
            { requestContext },
          ),
        );
      }
    }
  }

  /**
   * The project's card for a Linear issue by its stable id, wherever its identifier now points.
   * A live card wins over finished ones, as in the Linear rules and issue detail route.
   */
  async #linearCardByIssueId(
    record: FactoryDeferredDecisionRecord,
    decision: Extract<FactoryCommitDecision, { type: 'upsertLinkedWorkItem' }>,
    boards: BoardRegistry,
  ) {
    const issueId = decision.metadata?.linearIssueId;
    if (decision.source !== 'linear-issue' || typeof issueId !== 'string') return null;
    const items = await this.#storage.listShared({ orgId: record.orgId, factoryProjectId: record.factoryProjectId });
    const cards = items.filter(
      item => item.externalSource?.integrationId === 'linear' && item.workItem.metadata?.linearIssueId === issueId,
    );
    const card = cards.find(item => !isTerminalWorkItem(boards, item)) ?? cards[0];
    // The shared list is the cache itself: hand on a copy of the card.
    return card ? structuredClone(card) : null;
  }

  async #upsertLinkedItem(
    record: FactoryDeferredDecisionRecord,
    requested: Extract<FactoryCommitDecision, { type: 'upsertLinkedWorkItem' }>,
    causalChain: FactoryRuleCausalEntry[],
  ): Promise<void> {
    if (
      this.#factoryProjectExists &&
      !(await this.#factoryProjectExists({ orgId: record.orgId, factoryProjectId: record.factoryProjectId }))
    ) {
      return;
    }
    // A lost completion acknowledgement must not reinterpret a committed
    // materialization against a replacement installation.
    const existing = await this.#storage.getByProjectSource({
      orgId: record.orgId,
      factoryProjectId: record.factoryProjectId,
      source: externalSourceForDecision(requested),
    });
    // A pull request attached to its issue's card is filed already. Re-filing it (a replayed
    // or swept "opened") must not write its facts onto the card's primary issue source. A
    // reopen is the one fact it brings: the attached source is open again.
    if (
      existing &&
      externalSourceKey(existing.externalSource) !== externalSourceKey(externalSourceForDecision(requested))
    ) {
      const source = externalSourceForDecision(requested);
      const facts = workItemProviderAdapter(source).toSource(source, requested.metadata ?? null);
      // The card a pull request linked to may not have had its event yet (the delivery that
      // linked it lost a race); the event's key makes this a no-op once it has.
      if (requested.closesIssue?.workItemId === existing.id && record.workItemId === null) {
        await this.#queueLinkedPullRequestOpened(record, requested, existing, causalChain);
      }
      if (facts?.state === 'open') {
        await this.#storage.syncWorkItemSource({
          orgId: record.orgId,
          factoryProjectId: record.factoryProjectId,
          provider: facts.provider,
          externalId: facts.externalId,
          patch: current =>
            current.state === 'closed' || current.state === 'merged'
              ? { state: facts.state, metadata: { ...current.metadata, ...facts.metadata } }
              : null,
        });
      }
      return;
    }
    if (!existing && requested.attachTo) {
      // A card takes a pull request when its board reviews pull requests; elsewhere the pull
      // request is filed as its own card.
      const attachBoards = await this.#boards.load(record);
      if (
        await this.#attachLinkedItem(record, requested, requested.attachTo.workItemId, causalChain, card =>
          pullRequestReviewPhase(attachBoards.get(boardForWorkItem(card))) !== undefined ? { phase: null } : undefined,
        )
      ) {
        return;
      }
    }
    if (!existing && requested.closesIssue && (await this.#linkClosedIssue(record, requested, causalChain))) return;
    const materializedHere = existing?.metadata?.[FACTORY_RULE_MATERIALIZATION_KEY] === record.idempotencyKey;
    // Filing the card *was* the placement, so a retry of the same decision must not drag a card
    // that has since moved back down to the stage this decision filed it at. A card still where
    // this decision filed it goes on below, so the board engine answers for it even when an
    // earlier attempt stopped before asking.
    if (
      materializedHere &&
      requested.skipRules === true &&
      !(existing.board === requested.board && existing.stages.length === 1 && existing.stages[0] === requested.stage)
    )
      return;
    const boards = await this.#boards.load(record);
    // A Linear identifier changes when its issue moves teams; the card filed
    // under the old one is still this issue's card.
    const renamed = existing ? null : await this.#linearCardByIssueId(record, requested, boards);
    // Intake routes place only a card this decision files (or is still filing,
    // on a retry); a card already on the board stays where it is.
    const current = existing ?? renamed;
    const decision = !current
      ? await this.#routeArrival(record, requested, boards)
      : materializedHere
        ? await this.#resumeRoutedCard(record, current, requested, boards)
        : this.#keepRoutedCard(current, requested, boards);
    // No board took it: logged Not routed, and filed only once a rule takes it (Route again).
    if (!decision) return;
    if (materializedHere) {
      for (const suffix of ['destination', 'initial-entry']) {
        const replay = await this.#storage.getTransitionResultByIngress(
          record.orgId,
          record.factoryProjectId,
          `decision:${record.idempotencyKey}:${existing.id}:${suffix}`,
        );
        if (replay?.status === 'accepted' && replay.stage === decision.stage) {
          await this.#resolveNotRouted(record, decision.sourceKey);
          return;
        }
      }
    }
    assertFactoryDecisionTarget(decision, boards);
    const definition = boards.get(decision.board);
    if (!definition) throw new Error('Factory decision target board is not installed.');
    const initialPhase = definition.initialPhase;
    // `skipRules` files the card at the stage the decision names, as its first
    // entry, and runs none of the board's phase rules. Without it the card
    // enters through the board's initial phase and transitions from there, so
    // arrival and destination-entry rules both run.
    const skipRules = decision.skipRules === true;
    const entryStage = skipRules ? decision.stage : initialPhase;
    const parentWorkItemId =
      record.workItemId ??
      (await this.#resolveLinkedWorkItemParentId?.({
        orgId: record.orgId,
        factoryProjectId: record.factoryProjectId,
        decision,
      })) ??
      null;
    let result: UpsertWorkItemResult = renamed
      ? {
          created: false,
          item: renamed,
          previous: { stages: renamed.stages, sessionRoles: Object.keys(renamed.sessions) },
        }
      : await this.#storage.upsert({
          orgId: record.orgId,
          userId: 'factory-rule-dispatcher',
          factoryProjectId: record.factoryProjectId,
          input: {
            externalSource: externalSourceForDecision(decision),
            parentWorkItemId,
            title: decision.title,
            ...(decision.description ? { description: decision.description } : {}),
            board: decision.board,
            stages: [entryStage],
            sessions: {},
            metadata: { ...decision.metadata, [FACTORY_RULE_MATERIALIZATION_KEY]: record.idempotencyKey },
          },
          reuseMode: 'preserve',
        });
    // The item is filed once its card stands past initial entry; a retry of this decision resolves it too.
    const filed = () => this.#resolveNotRouted(record, decision.sourceKey);
    const itemBoard = boardForWorkItem(result.item);
    // A pull request's own card already on another board that reviews pull requests (the retired
    // Review board, for a project still using it) stays there: filing its pull request again acts
    // on it where it sits, in that board's own review phase.
    const keptReview =
      itemBoard !== decision.board && isPullRequestCard({ source: workItemSource(result.item.externalSource) })
        ? pullRequestReviewPhase(boards.get(itemBoard))
        : undefined;
    const board = keptReview === undefined ? decision.board : itemBoard;
    const placeStage =
      keptReview !== undefined && decision.stage === pullRequestReviewPhase(definition) ? keptReview : decision.stage;
    if (!skipRules && itemBoard !== board) {
      throw new Error(`The work item belongs to board "${itemBoard}", not "${board}".`);
    }
    // A re-evaluation for an already-filed card (poll/reconcile re-emitting
    // "opened") resolves the card itself as the triggering item; it is not
    // its own parent.
    if (!result.item.parentWorkItemId && parentWorkItemId && parentWorkItemId !== result.item.id) {
      const item = await this.#storage.setParentWorkItemIfMissing({
        orgId: record.orgId,
        id: result.item.id,
        userId: 'factory-rule-dispatcher',
        parentWorkItemId,
      });
      if (item) result = { ...result, item };
    }
    // A `skipRules` decision is a placement and nothing else: the backfill would
    // otherwise walk the arrival decision's facts back onto an existing card,
    // restamping trust the sweep deliberately left unanswered.
    if (!result.created && !skipRules) {
      // Backfill source facts (e.g. sourceCreatedAt) that older cards were filed
      // without. Fill-only: never overwrite, and never adopt the card as
      // materialized by this decision.
      const providerKeys = workItemProviderAdapter(result.item.externalSource).providerMetadataKeys;
      const missing = Object.fromEntries(
        Object.entries(decision.metadata ?? {}).filter(
          ([key]) =>
            key !== FACTORY_RULE_MATERIALIZATION_KEY &&
            (providerKeys.includes(key) ? result.item.workItem.metadata?.[key] : result.item.metadata?.[key]) ===
              undefined,
        ),
      );
      if (Object.keys(missing).length > 0) {
        const filled = await this.#storage.syncCard({
          orgId: record.orgId,
          id: result.item.id,
          userId: 'factory-rule-dispatcher',
          patch: { metadata: missing },
          fillOnly: true,
        });
        if (filled) result = { ...result, item: filled.item };
      }
    }
    if (skipRules) {
      // Creation already filed the card at `stage`; the engine still answers for it, and the
      // default engine finds it where it belongs. An existing card — one a reconcile pass files
      // again, say — is placed there the same way, through a cross-board relocation, so no phase
      // rule runs for it and no transition is recorded.
      // Another decision of the same delivery (a pull request attaching to this card, say) can
      // change the card in between; a placement skipped for that reason is retried on a fresh read.
      let item: Card | null = result.item;
      let outcome: Awaited<ReturnType<FactoryBoardEngine['requestPlacement']>> = 'skipped';
      for (let attempt = 0; item && attempt < 3; attempt += 1) {
        outcome = await this.#boardEngine.requestPlacement({
          workItems: this.#storage,
          boardRegistry: boards,
          userId: 'factory-rule-dispatcher',
          item,
          targetBoard: board,
          targetStage: placeStage,
        });
        if (outcome !== 'skipped') break;
        const fresh = await this.#storage.get({ orgId: record.orgId, id: item.id });
        item = fresh && fresh.revision !== item.revision ? fresh : null;
      }
      // A card this decision created and the engine would not file is not left filed, unless
      // something else changed it since; the refusal stands either way.
      const filedHere =
        result.created || result.item.metadata?.[FACTORY_RULE_MATERIALIZATION_KEY] === record.idempotencyKey;
      if (filedHere && outcome === 'skipped') {
        // Guarded by the card as this decision filed it. A retry no longer has that read, so it
        // deletes only a card untouched since creation: first revision, never updated.
        await this.#storage.delete({
          orgId: record.orgId,
          id: result.item.id,
          purgeRuleState: false,
          ...(result.created
            ? { expectedRevision: result.item.revision, expectedUpdatedAt: result.item.updatedAt }
            : { expectedRevision: 1, expectedUpdatedAt: result.item.createdAt }),
        });
        throw new FactoryRuleRejectedError('forbidden', `The board engine refused to file the card on ${board}.`);
      }
      await filed();
      return;
    }
    const materializedByDecision = result.item.metadata?.[FACTORY_RULE_MATERIALIZATION_KEY] === record.idempotencyKey;
    if (!materializedByDecision && (decision.stage === initialPhase || !result.item.stages.includes(initialPhase))) {
      await filed();
      return;
    }

    let expectedRevision = result.item.revision;
    if (materializedByDecision) {
      const initial = await this.#boardEngine.requestMove({
        orgId: record.orgId,
        factoryProjectId: record.factoryProjectId,
        workItemId: result.item.id,
        board,
        stage: initialPhase,
        expectedRevision,
        actor: deferredActor(record),
        ingress: { type: 'rule', identity: `decision:${record.idempotencyKey}:${result.item.id}:initial-entry` },
        cause: 'linked_item_materialized',
        causalChain,
        initialEntry: true,
      });
      if (initial.status === 'rejected') {
        if (result.created)
          await this.#storage.delete({ orgId: record.orgId, id: result.item.id, purgeRuleState: false });
        throw new FactoryRuleRejectedError(initial.code, initial.reason);
      }
      expectedRevision = initial.revision;
    }
    await filed();
    if (decision.stage === initialPhase) return;

    const moved = await this.#boardEngine.requestMove({
      orgId: record.orgId,
      factoryProjectId: record.factoryProjectId,
      workItemId: result.item.id,
      board,
      stage: decision.stage,
      expectedRevision,
      actor: { type: 'system', id: 'factory-rule-dispatcher' },
      ingress: { type: 'rule', identity: `decision:${record.idempotencyKey}:${result.item.id}:destination` },
      cause: materializedByDecision ? 'linked_item_materialized' : 'linked_item_reconciled',
      causalChain,
      // The stage is what intake resolved — a route or the project's default — so, as with a
      // route's status-event move, the first phase's next phases don't restrict it. Only for the
      // card this decision files, though: a reconciled card keeps its board's edges.
      ...(materializedByDecision ? { routeFiling: true } : {}),
    });
    if (moved.status === 'rejected') throw new FactoryRuleRejectedError(moved.code, moved.reason);
  }

  /**
   * Files a pull or merge request on the existing card `workItemId`, as one more source, when
   * `admit` takes the card as it is now; the card then moves to the phase `admit` names when its
   * board allows it. Returns false when the card can't take it (gone, finished, a pull request's
   * own card, refused by `admit`, or another card took the record first), so the caller files the
   * record as usual. `admit` runs again on a fresh read whenever the card changed in between.
   */
  async #attachLinkedItem(
    record: FactoryDeferredDecisionRecord,
    decision: Extract<FactoryCommitDecision, { type: 'upsertLinkedWorkItem' }>,
    workItemId: string,
    causalChain: FactoryRuleCausalEntry[],
    admit: (card: Card) => { phase: string | null } | undefined,
    cardMetadata?: (metadata: Record<string, unknown>, card: Card) => Record<string, unknown>,
    afterAttach?: (card: Card) => Promise<void>,
  ): Promise<boolean> {
    // A dry run of the work item split has no sources table to attach to: the pull request
    // gets its own card, as before.
    if (this.#storage.legacyMode) return false;
    const boards = await this.#boards.load(record);
    let attached: { card: Card; phase: string | null } | undefined;
    for (let attempt = 0; attempt < 3 && !attached; attempt++) {
      const card = await this.#storage.get({ orgId: record.orgId, id: workItemId });
      if (
        !card ||
        card.factoryProjectId !== record.factoryProjectId ||
        isTerminalWorkItem(boards, card) ||
        isPullRequestCard({ source: workItemSource(card.externalSource) })
      ) {
        return false;
      }
      const admitted = admit(card);
      if (!admitted) return false;
      try {
        // At the revision `admit` read: work starting or another pull request landing in between
        // sends the record round again.
        const result = await this.#storage.attachSource({
          orgId: record.orgId,
          id: card.id,
          source: externalSourceForDecision(decision),
          metadata: decision.metadata ?? null,
          expectedRevision: card.revision,
          // The card as `admit` read it: the attach commits at that revision.
          ...(cardMetadata
            ? { cardMetadata: (metadata: Record<string, unknown>) => cardMetadata(metadata, card) }
            : {}),
        });
        if (!result) return false;
        attached = { card: result.item, phase: admitted.phase };
      } catch (error) {
        if (error instanceof WorkItemSourceConflictError) return false;
        if (error instanceof WorkItemUpdateConflictError) continue;
        throw error;
      }
    }
    if (!attached) return false;
    const { card, phase } = attached;
    await afterAttach?.(card);
    const stage = card.stages.length === 1 ? card.stages[0] : undefined;
    const board = boards.get(boardForWorkItem(card));
    if (!phase || !stage || stage === phase) return true;
    if (!board?.allowsTransition(stage, phase)) {
      console.warn(
        `[factory] attached a pull request to ${card.id}, which stays in ${stage}: its board has no move to ${phase}`,
      );
      return true;
    }
    const moved = await this.#boardEngine.requestMove({
      orgId: record.orgId,
      factoryProjectId: record.factoryProjectId,
      workItemId: card.id,
      board: board.id,
      stage: phase,
      expectedRevision: card.revision,
      actor: { type: 'system', id: 'factory-rule-dispatcher' },
      ingress: { type: 'rule', identity: `decision:${record.idempotencyKey}:${card.id}:attach` },
      cause: 'linked_item_attached',
      causalChain,
    });
    // The pull request is on the card either way, and a retry would not move it.
    if (moved.status === 'rejected') {
      console.warn(
        `[factory] attached a pull request to ${card.id} but could not move it to ${phase}: ${moved.code}: ${moved.reason}`,
      );
    }
    return true;
  }

  /**
   * Links a pull or merge request to the card of the issue it closes, whoever opened it: Factory
   * does this itself, before intake, wherever the card sits, so long as it is unfinished. Linking
   * runs nothing. An outsider's pull request is recorded as untrusted on the card, so it never
   * becomes the card's working pull request on its own; a person picks it. The card then gets the
   * pull request's `pull_request.opened`, so its board's own card-move rules decide whether it moves.
   */
  async #linkClosedIssue(
    record: FactoryDeferredDecisionRecord,
    decision: Extract<FactoryCommitDecision, { type: 'upsertLinkedWorkItem' }>,
    causalChain: FactoryRuleCausalEntry[],
  ): Promise<boolean> {
    if (decision.skipRules === true || record.workItemId !== null) return false;
    const trusted = authorTrusted(decision.metadata);
    const trustKey = this.#pullRequestTrustKey(decision);
    return this.#attachLinkedItem(
      record,
      decision,
      decision.closesIssue!.workItemId,
      causalChain,
      () => ({ phase: null }),
      (metadata, card) => {
        const links = linkedPullRequests(metadata);
        const withLink = {
          ...metadata,
          [LINKED_PULL_REQUESTS_KEY]: { ...links, [trustKey]: links[trustKey] ?? linkFacts(card, trusted, trustKey) },
        };
        if (trusted) return withLink;
        const listed = metadata[UNTRUSTED_PULL_REQUESTS_KEY];
        const untrusted = Array.isArray(listed) ? listed.filter(entry => typeof entry === 'string') : [];
        return untrusted.includes(trustKey)
          ? withLink
          : { ...withLink, [UNTRUSTED_PULL_REQUESTS_KEY]: [...untrusted, trustKey] };
      },
      card => this.#queueLinkedPullRequestOpened(record, decision, card, causalChain),
    );
  }

  /** The key a card lists an untrusted attached pull request under (see `UNTRUSTED_PULL_REQUESTS_KEY`). */
  #pullRequestTrustKey(decision: Extract<FactoryCommitDecision, { type: 'upsertLinkedWorkItem' }>): string {
    const source = externalSourceForDecision(decision);
    return pullRequestTrustKey(workItemProviderAdapter(source).toSource(source, decision.metadata ?? null)!);
  }

  /**
   * Hands the card a linked pull request's `pull_request.opened`, with the facts saved when it
   * joined (the card's phase then, and whether a trusted open pull request was already on it), so
   * a retry after the card changed still describes the link as it happened. Keyed by the card and
   * the pull request, so whichever delivery files the pull request, and however often, the card
   * gets the event once.
   */
  async #queueLinkedPullRequestOpened(
    record: FactoryDeferredDecisionRecord,
    decision: Extract<FactoryCommitDecision, { type: 'upsertLinkedWorkItem' }>,
    card: Card,
    causalChain: FactoryRuleCausalEntry[],
  ): Promise<void> {
    const sourceKey = externalSourceKey(externalSourceForDecision(decision));
    const key = `linked-pull-request:${card.id}:${sourceKey}`;
    const trustKey = this.#pullRequestTrustKey(decision);
    // A link from before the facts were saved with it reads them off the card as it is now.
    const link =
      linkedPullRequests(card.metadata)[trustKey] ?? linkFacts(card, authorTrusted(decision.metadata), trustKey);
    const queued = await this.#storage.commitRuleEvaluation({
      orgId: record.orgId,
      factoryProjectId: record.factoryProjectId,
      workItemId: card.id,
      ingress: { identity: `decision:${key}` },
      expectedRevision: card.revision,
      actor: { type: 'system', id: 'factory-rule-dispatcher' },
      outcome: { status: 'accepted' },
      decisions: [
        {
          type: 'routeEvent',
          idempotencyKey: key,
          event: {
            type: 'pull_request.opened',
            pullRequestTrusted: link.trusted,
            // The author opened it, so the opener's trust is the author's.
            actorTrusted: link.trusted,
            closedIssue: { phase: link.phase, hasPullRequest: link.hasPullRequest },
          },
        },
      ],
      causalChain,
      now: new Date(),
    });
    if (queued.status === 'stale') {
      throw new Error('Factory linked pull request event was not queued: the work item changed concurrently.');
    }
  }

  /**
   * Leaves a warning in the decision log for each card-move rule that matched but whose target
   * couldn't take the card; a redelivery of the same event replaces it.
   */
  async #logSkippedRoutes(
    record: FactoryDeferredDecisionRecord,
    item: Card,
    event: BoardEventFacts,
    skipped: readonly SkippedEventRoute[],
  ): Promise<void> {
    if (!this.#intakeRoutes || skipped.length === 0) return;
    const scope = { orgId: record.orgId, factoryProjectId: record.factoryProjectId };
    for (const skip of skipped) {
      await this.#intakeRoutes.recordIntakeDecision(scope, {
        idempotencyKey: `rule-skipped:${record.idempotencyKey}:${skip.routeId}`,
        outcome: 'rule_skipped',
        boardKey: skip.boardKey,
        routeId: skip.routeId,
        reason: `The card-move rule matched ${event.type} but was skipped: ${skip.reason}.`,
        sourceKey: item.externalSource?.externalId ?? null,
        title: item.title,
        url: item.externalSource?.url ?? null,
      });
    }
  }

  /** Marks the item's Not routed record, if any, resolved: its card is filed. */
  async #resolveNotRouted(record: FactoryDeferredDecisionRecord, sourceKey: string): Promise<void> {
    await this.#intakeRoutes?.resolveNotRouted(
      { orgId: record.orgId, factoryProjectId: record.factoryProjectId },
      sourceKey,
      'factory-rule-dispatcher',
    );
  }

  /**
   * Places an arrival where intake says (see `resolveIntake`). The board and phase an
   * integration's rule named don't count; only a decision placing the card outright (`skipRules`)
   * keeps its own. Undefined when no board takes it: it is logged Not routed and no card is filed.
   * Every decision is logged, keyed by the arrival's decision so a redelivery replaces its row.
   */
  async #routeArrival(
    record: FactoryDeferredDecisionRecord,
    decision: Extract<FactoryCommitDecision, { type: 'upsertLinkedWorkItem' }>,
    boards: BoardRegistry,
  ): Promise<Extract<FactoryCommitDecision, { type: 'upsertLinkedWorkItem' }> | undefined> {
    if (decision.skipRules === true) return decision;
    // A card another card's rule files (a board's child card) goes where that
    // board put it; routes place only what arrives from outside.
    if (record.workItemId !== null) return decision;
    // Without the rules no board can be named for it: the arrival waits for them.
    if (!this.#intakeRoutes) throw new Error('Intake rules are unavailable right now.');
    const scope = { orgId: record.orgId, factoryProjectId: record.factoryProjectId };
    const [routes, order] = await Promise.all([
      this.#intakeRoutes.listIntakeRoutes(scope),
      this.#intakeRoutes.readIntakeOrder(scope, { boards: [...boards.keys()] }),
    ]);
    const facts = await arrivalRuleFacts(decision, {
      factoryProjectId: record.factoryProjectId,
      registry: boards,
      card: id => this.#storage.get({ orgId: record.orgId, id }),
    });
    const resolution = resolveIntake({
      routes,
      order: order.boardKeys,
      facts,
      registry: boards,
    });
    const logged = {
      idempotencyKey: record.idempotencyKey,
      sourceKey: decision.sourceKey,
      title: decision.title,
      url: decision.url,
    };
    if (resolution.outcome === 'not_routed') {
      await this.#intakeRoutes.recordIntakeDecision(scope, {
        ...logged,
        outcome: 'not_routed',
        reason: resolution.reason,
        arrival: { ...decision },
      });
      return undefined;
    }
    await this.#intakeRoutes.recordIntakeDecision(scope, {
      ...logged,
      outcome: 'placed',
      boardKey: resolution.board,
      routeId: resolution.routeId,
    });
    return {
      ...decision,
      board: resolution.board,
      stage: resolution.phase,
      ...(resolution.routeId !== null && {
        metadata: { ...decision.metadata, [INTAKE_ROUTE_METADATA_KEY]: resolution.routeId },
      }),
    };
  }

  /**
   * A retry of the decision that filed `existing` finishes the filing where it started: on the
   * card's board, at the phase its route names now, or the board's first phase when the route was
   * deleted, disabled or re-pointed since. Routes are not re-run, so an edit cannot send the card
   * to a board it isn't on.
   */
  async #resumeRoutedCard(
    record: FactoryDeferredDecisionRecord,
    existing: Card,
    decision: Extract<FactoryCommitDecision, { type: 'upsertLinkedWorkItem' }>,
    boards: BoardRegistry,
  ): Promise<Extract<FactoryCommitDecision, { type: 'upsertLinkedWorkItem' }>> {
    const routeId = existing.metadata?.[INTAKE_ROUTE_METADATA_KEY];
    if (typeof routeId !== 'string') return decision;
    const board = boards.get(boardForWorkItem(existing));
    if (!board) return decision;
    const routes = this.#intakeRoutes
      ? await this.#intakeRoutes.listIntakeRoutes({ orgId: record.orgId, factoryProjectId: record.factoryProjectId })
      : [];
    const route = routes.find(entry => entry.id === routeId && entry.enabled && entry.target.boardKey === board.id);
    return {
      ...decision,
      board: board.id,
      stage: resumeLandingPhase(board, route?.target.phaseKey, cardRuleFacts(existing), hasPullRequest(existing)),
      metadata: { ...decision.metadata, [INTAKE_ROUTE_METADATA_KEY]: routeId },
    };
  }

  /**
   * A card an intake route placed stays on the route's board when its source is filed again
   * (a reconcile replaying "opened"): the decision lands on the card's board at its first phase,
   * so it only backfills facts and moves nothing. An explicit placement (`skipRules`) still wins.
   */
  #keepRoutedCard(
    existing: Card,
    decision: Extract<FactoryCommitDecision, { type: 'upsertLinkedWorkItem' }>,
    boards: BoardRegistry,
  ): Extract<FactoryCommitDecision, { type: 'upsertLinkedWorkItem' }> {
    if (decision.skipRules === true || !placedByIntakeRoute(existing)) return decision;
    const board = boards.get(boardForWorkItem(existing));
    if (!board || board.id === decision.board) return decision;
    return { ...decision, board: board.id, stage: board.initialPhase };
  }
  /** Moves the card as a rule decided, then queues the decision's message for the card's session. */
  async #applyTransition(
    record: FactoryDeferredDecisionRecord,
    decision: Extract<FactoryCommitDecision, { type: 'transition' }>,
    nextChain: FactoryRuleCausalEntry[],
  ): Promise<void> {
    const item = await this.#requireItem(record);
    const replay = await this.#storage.getTransitionResultByIngress(
      record.orgId,
      record.factoryProjectId,
      `decision:${record.idempotencyKey}`,
    );
    if (!replay) assertFactoryDecisionTarget(decision, await this.#boards.load(record), item.board ?? undefined);
    // A refusal already recorded for this decision (the engine refused the tool-result move that
    // queued it, say) stands: the engine is not asked again under another cause.
    if (replay?.status === 'rejected') {
      const code = replay.code as FactoryRuleRejectionCode;
      throw new FactoryRuleRejectedError(code, String(replay.reason), code !== 'stale');
    }
    // A move that waits out the card's run and finds the card already there (Factory's reviewer sent
    // it back to the same phase first, say) only delivers its message, into whatever runs there now.
    // A re-entry still moves: entering the phase again is what it asks for.
    const arrived =
      decision.afterRun === true &&
      decision.reenter !== true &&
      boardForWorkItem(item) === decision.board &&
      item.stages.length === 1 &&
      item.stages[0] === decision.stage;
    // Checked again on the next claim: the run may still be going then.
    if (
      !replay &&
      decision.afterRun &&
      !arrived &&
      (await this.hasRunInFlightOnCard({
        orgId: record.orgId,
        factoryProjectId: record.factoryProjectId,
        workItemId: item.id,
      }))
    ) {
      throw new FactoryDecisionPostponed();
    }
    if (!arrived) {
      const result = await this.#boardEngine.requestMove({
        orgId: record.orgId,
        factoryProjectId: record.factoryProjectId,
        workItemId: item.id,
        board: decision.board,
        stage: decision.stage,
        expectedRevision: item.revision,
        actor: record.approvedBy
          ? { type: 'human', id: record.approvedBy }
          : { type: 'system', id: 'factory-rule-dispatcher' },
        ingress: { type: 'rule', identity: `decision:${record.idempotencyKey}` },
        cause: 'rule_decision',
        causalChain: nextChain,
        ...(decision.reenter ? { reenter: true } : {}),
      });
      // The refusal is recorded under this decision's fixed ingress, so a retry replays it
      // unchanged; only a stale refusal is left unrecorded for a retry at the new revision.
      if (result.status === 'rejected') {
        throw new FactoryRuleRejectedError(result.code, result.reason, result.code !== 'stale');
      }
    }
    const transitionMessage = decision.message;
    if (!transitionMessage) return;
    // The message may wake an idle session and hold it for a whole agent
    // run, so it is queued as its own sendMessage decision for the run
    // pool; the stage change above never waits on run capacity. Keyed by
    // this decision, so a retry replays rather than queueing it twice.
    const moved = await this.#storage.get({ orgId: record.orgId, id: item.id });
    if (!moved) return;
    const messageKey = `${record.idempotencyKey}:message`;
    // Keyed by revision so a retry after a concurrent write commits under a
    // fresh identity at the item's new revision.
    const queued = await this.#storage.commitRuleEvaluation({
      orgId: record.orgId,
      factoryProjectId: record.factoryProjectId,
      workItemId: item.id,
      ingress: { identity: `decision:${messageKey}@${moved.revision}` },
      expectedRevision: moved.revision,
      actor: record.actor ?? { type: 'system', id: 'factory-rule-dispatcher' },
      outcome: { status: 'accepted' },
      decisions: [
        {
          type: 'sendMessage',
          idempotencyKey: messageKey,
          message: transitionMessage.text,
          priority: 'high',
          idleBehavior: 'wake',
          ...(transitionMessage.role !== undefined ? { role: transitionMessage.role } : {}),
        },
      ],
      causalChain: nextChain,
      now: new Date(),
    });
    if (queued.status === 'missing') return;
    if (queued.status === 'stale') {
      throw new Error('Factory transition message was not queued: the work item changed concurrently.');
    }
    const queuedStatus = (queued.result as { status?: string }).status;
    if (queuedStatus !== 'accepted') {
      throw new Error(`Factory transition message was not queued: ${queuedStatus ?? 'unknown'}.`);
    }
  }

  /**
   * Moves a card where the project's intake routes send it on a status event. A move into a
   * working or resting phase waits for the run in flight on the card to end, going back to the
   * queue without holding a dispatch slot until it has; a move into a
   * terminal phase does not, so terminal cleanup stops that run at once, as a close always has.
   * A close moves only an unfinished card and a reopen only a finished one. When no route takes
   * the card, it stays. A route's move is a system
   * move by the route: recorded in the card's history and audit, keyed so a replayed delivery
   * moves nothing twice.
   */
  async #routeEvent(
    record: FactoryDeferredDecisionRecord,
    event: BoardEventFacts,
    causalChain: FactoryRuleCausalEntry[],
    fallback?: Extract<FactoryCommitDecision, { type: 'transition' }>,
  ): Promise<void> {
    const identity = eventRouteIngress(record.idempotencyKey);
    if (await this.#storage.getTransitionResultByIngress(record.orgId, record.factoryProjectId, identity)) return;
    if (await this.#statusEventOvertaken(record)) throw new FactoryDecisionSuperseded();
    const resolve = async () => {
      const item = await this.#requireItem(record);
      const boards = await this.#boards.load(record);
      const board = boards.get(boardForWorkItem(item));
      if (!board) return undefined;
      // Without stored routes, the Work board's default event moves still decide.
      const routes = this.#intakeRoutes
        ? await this.#intakeRoutes.listIntakeRoutes({ orgId: record.orgId, factoryProjectId: record.factoryProjectId })
        : BUILT_IN_EVENT_ROUTES;
      const skipped: SkippedEventRoute[] = [];
      const plan = planEventMove({
        routes,
        event,
        item,
        registry: boards,
        ...(fallback && { fallback: { stage: fallback.stage } }),
        onSkip: skip => skipped.push(skip),
      });
      await this.#logSkippedRoutes(record, item, event, skipped);
      if (plan.outcome === 'rule_default') return { item, board, fallback: true as const };
      if (plan.outcome !== 'moves') return undefined;
      return { item, board, route: plan.move, target: boards.get(plan.move.board)! };
    };
    const first = await resolve();
    if (!first) return;
    if ('fallback' in first) {
      if (fallback) await this.#applyTransition(record, fallback, causalChain);
      return;
    }
    // Checked again on the next claim: the card may have moved, or the routes changed, by then.
    if (!first.target.isTerminal(first.route.phase) && (await this.#cardRunInFlight(record, first.item))) {
      throw new FactoryDecisionPostponed();
    }
    const { item, board, route } = first;
    const crossesBoards = route.board !== board.id;
    const result = await this.#boardEngine.requestMove({
      orgId: record.orgId,
      factoryProjectId: record.factoryProjectId,
      workItemId: item.id,
      board: board.id,
      ...(crossesBoards ? { toBoard: route.board } : {}),
      stage: route.phase,
      expectedRevision: item.revision,
      actor: { type: 'system', id: `intake-route:${route.routeId}` },
      ingress: { type: 'rule', identity },
      cause: 'event_route',
      causalChain,
      eventRoute: { routeId: route.routeId },
    });
    // A refusal is the card's answer (recorded on it); only a lost revision race is worth a retry.
    if (result.status === 'rejected' && result.code === 'stale')
      throw new FactoryRuleRejectedError(result.code, result.reason);
    // Work the old board proposed for the card is not the new board's to run; what the move queued
    // for the new board stays, even once another worker has parked it as a proposal.
    if (result.status === 'accepted' && crossesBoards) {
      await this.#storage.supersedeDecisionsForWorkItem({
        orgId: record.orgId,
        factoryProjectId: record.factoryProjectId,
        workItemId: item.id,
        except: result.decisions.map(decision => String(decision.idempotencyKey)),
        supersededAt: new Date(),
      });
    }
  }

  /**
   * Whether the card's session has a run in flight. A binding with no recorded owner never
   * started a run, so it has none.
   */
  async #cardRunInFlight(record: FactoryDeferredDecisionRecord, item: Pick<Card, 'sessions'>): Promise<boolean> {
    const binding = await this.#findBinding(record);
    const startedBy = binding ? item.sessions[binding.role]?.startedBy : undefined;
    if (!binding || !startedBy) return false;
    await this.#primeCredentials?.({ orgId: record.orgId, userId: startedBy });
    const session = await this.#findSession(binding, { userId: startedBy, orgId: record.orgId });
    return session !== undefined && (await this.#hasRunInFlight(session, binding));
  }

  /**
   * The one update event an update decision stands for, or undefined when it has nothing to do.
   * Updates to the same card of the same kind (work item or pull request, the card's own session
   * or anyone else) and to the same pull request fold into the newest one: an older one gives way to it, and the newest carries
   * the net change of every one since the group last moved the card, so a label added then removed
   * nets out. The newest waits until no update has arrived for {@link UPDATE_BURST_MS}, and one
   * from the card's own session also until the session's run ends.
   */
  async #foldUpdates(
    record: FactoryDeferredDecisionRecord,
    decision: Extract<FactoryCommitDecision, { type: 'routeEvent' }>,
    now: Date,
  ): Promise<BoardEventFacts | undefined> {
    if (!record.workItemId) return undefined;
    const group = updateGroup(
      await this.#storage.listDeferredDecisions(record.orgId, record.factoryProjectId, {
        workItemId: record.workItemId,
      }),
      decision,
    );
    const { superseded, since, event } = await foldUpdate(group, record.id, other =>
      this.#moveCommitted(record, other),
    );
    // A newer update not given up on carries this one's change: it folded it, or will.
    if (superseded) throw new FactoryDecisionSuperseded();
    // An older one still leased may be moving the card right now, so wait for it. One claimed in
    // the same batch as this one (same owner, same lease, before any renewal) sees this one and
    // gives way. Lease renewal rewrites `updatedAt`, so it can't tell when the older one was claimed.
    const sameClaim = (other: FactoryDeferredDecisionRecord) =>
      other.leaseOwner === record.leaseOwner && other.leaseExpiresAt?.getTime() === record.leaseExpiresAt?.getTime();
    if (since.some(other => other.status === 'leased' && !sameClaim(other))) {
      throw new FactoryDecisionPostponed();
    }
    const quietAt = record.createdAt.getTime() + UPDATE_BURST_MS;
    if (now.getTime() < quietAt) throw new FactoryDecisionPostponed(new Date(quietAt));
    if (decision.fromCardSession) {
      const item = await this.#requireItem(record);
      if (await this.#cardRunInFlight(record, item)) throw new FactoryDecisionPostponed();
    }
    return event;
  }

  /** Whether `other`'s card move committed, even if its decision never finished. */
  async #moveCommitted(record: FactoryDeferredDecisionRecord, other: FactoryDeferredDecisionRecord): Promise<boolean> {
    const identity = eventRouteIngress(other.idempotencyKey);
    return Boolean(await this.#storage.getTransitionResultByIngress(record.orgId, record.factoryProjectId, identity));
  }

  /**
   * Whether a later status event was queued for the same card: the source's last word wins, so a
   * close still queued when the issue is reopened moves nothing. Of events queued in the same
   * millisecond, the one with the greatest id is the last; one already settled had its turn.
   */
  async #statusEventOvertaken(record: FactoryDeferredDecisionRecord): Promise<boolean> {
    if (!record.workItemId || !isStatusEventDecision(record.decision)) return false;
    const decisions = await this.#storage.listDeferredDecisions(record.orgId, record.factoryProjectId, {
      workItemId: record.workItemId,
    });
    return decisions.some(
      other =>
        other.id !== record.id &&
        isStatusEventDecision(other.decision) &&
        (other.createdAt.getTime() > record.createdAt.getTime() ||
          (other.createdAt.getTime() === record.createdAt.getTime() &&
            other.completedAt === null &&
            other.id > record.id)),
    );
  }

  async #requireItem(record: FactoryDeferredDecisionRecord) {
    if (!record.workItemId) throw new Error('Factory decision is not linked to a work item.');
    const item = await this.#storage.get({ orgId: record.orgId, id: record.workItemId });
    if (!item) throw new Error('Factory work item not found.');
    return item;
  }

  async #findBinding(
    record: FactoryDeferredDecisionRecord,
    role?: string,
  ): Promise<FactoryRunBindingRecord | undefined> {
    if (!record.workItemId) throw new Error('Factory decision is not linked to a work item.');
    const bindings = await this.#storage.listRunBindings(record.orgId, record.factoryProjectId, record.workItemId);
    const active = bindings.filter(
      candidate => candidate.status === 'active' && (role === undefined || candidate.role === role),
    );
    // Without a role, the session that authored the card's change request answers for the card: it owns the work.
    let builder: string | undefined;
    if (role === undefined && active.length > 1) {
      const item = await this.#storage.get({ orgId: record.orgId, id: record.workItemId });
      builder = item
        ? changeRequestAuthorContext((await this.#boards.load(record)).get(boardForWorkItem(item)), item)
        : undefined;
    }
    return active.sort((left, right) => {
      if (builder !== undefined && left.role === builder && right.role !== builder) return -1;
      if (builder !== undefined && right.role === builder && left.role !== builder) return 1;
      return right.createdAt.getTime() - left.createdAt.getTime() || left.id.localeCompare(right.id);
    })[0];
  }

  async #requireBinding(record: FactoryDeferredDecisionRecord, role?: string): Promise<FactoryRunBindingRecord> {
    const binding = await this.#findBinding(record, role);
    if (!binding) {
      throw new FactoryDispatchError(
        'session_unavailable',
        role ? `No active Factory binding for role ${role}.` : 'No active Factory binding.',
      );
    }
    return binding;
  }

  /**
   * Points the card's live session at new activity on its source. The message
   * is written here from the decision's pointers, never from provider text.
   * Activity while the session is busy waits as one pending notification per
   * card and kind of activity, counting how many arrived; an idle session is
   * woken unless the decision asks to only persist. A card nobody is working
   * has nobody to tell, so it is dropped.
   */
  async #signalActivity(
    record: FactoryDeferredDecisionRecord,
    decision: Extract<FactoryCommitDecision, { type: 'signalActivity' }>,
  ): Promise<void> {
    if (!record.workItemId) return;
    const binding = await this.#findBinding(record);
    if (!binding) return;
    const item = await this.#storage.get({ orgId: record.orgId, id: record.workItemId });
    const startedBy = item?.sessions[binding.role]?.startedBy;
    if (!startedBy) throw new Error(`Factory binding ${binding.id} has no authenticated session owner.`);
    await this.#primeCredentials?.({ orgId: record.orgId, userId: startedBy });
    const session = await this.#requireSession(binding, { userId: startedBy, orgId: record.orgId });
    const author = decision.author
      ? `@${decision.author}${decision.authorTrusted ? '' : ' (untrusted author)'}`
      : decision.authorTrusted
        ? undefined
        : 'an untrusted author';
    const message =
      decision.event === 'work_item.commented'
        ? `New comment${author ? ` by ${author}` : ''} on ${decision.reference}: ${decision.url}`
        : `${decision.reference} was edited${author ? ` by ${author}` : ''}: ${decision.url}`;
    // An untrusted author never starts a run, nor does a source that can't tell Factory's own
    // comments apart. Core never wakes a thread for a low-priority notification on any path;
    // a medium one can still wake it through a summary if the busy run ends mid-delivery.
    const wakes = decision.authorTrusted && decision.idleBehavior !== 'persist';
    await awaitNotification(() =>
      session.sendNotificationSignal(
        {
          source: 'factory',
          kind: 'source-activity',
          summary: message,
          priority: wakes ? 'medium' : 'low',
          sourceId: record.id,
          dedupeKey: record.idempotencyKey,
          coalesceKey: `${record.workItemId}:${decision.event}`,
        },
        {
          ifActive: { behavior: 'persist' },
          ifIdle: { behavior: wakes ? 'wake' : 'persist' },
          requestContext: factoryRequestContext({ session, binding, userId: startedBy, orgId: record.orgId }),
        },
      ),
    );
  }

  async #messageBinding(
    record: FactoryDeferredDecisionRecord,
    decision: Extract<FactoryCommitDecision, { type: 'sendMessage' }>,
  ): Promise<FactoryRunBindingRecord | undefined> {
    if (decision.prepareBinding && decision.role !== undefined) {
      return this.#requireOrPrepareBinding(record, decision.role);
    }
    return this.#findBinding(record, decision.role);
  }

  /**
   * A role is superseded when its binding was revoked by a later role taking
   * the same session (`prepareRunBinding` revokes every other active binding on
   * that session). Only a hand-on — the running agent or a person moving the
   * card — produces that shape, so the role's job is done: its decision is not
   * owed a retry, and whatever ends the shared turn afterwards belongs to the
   * successor's decision. A revoke with no successor (terminal cleanup, an
   * operator pulling the seat) is not supersession and still fails as before.
   * Only a hand-on that happened after this decision was queued counts: a
   * fresh decision for the role (the card came back to it) must still dispatch
   * even though an older revoked binding for that role is on record.
   */
  async #decisionOvertaken(record: FactoryDeferredDecisionRecord, role: string): Promise<boolean> {
    if (!record.workItemId) return false;
    const [item, siblings] = await Promise.all([
      this.#storage.get({ orgId: record.orgId, id: record.workItemId }),
      this.#storage.listDecisionsForEvaluations(record.orgId, record.factoryProjectId, [record.evaluationId]),
    ]);
    return decisionOvertaken({ boards: await this.#boards.load(record), item, record, role, siblings });
  }

  async #roleSuperseded(record: FactoryDeferredDecisionRecord, role: string): Promise<boolean> {
    if (!record.workItemId) return false;
    const bindings = await this.#storage.listRunBindings(record.orgId, record.factoryProjectId, record.workItemId);
    const own = bindings.filter(candidate => candidate.role === role);
    // An active seat for this role still runs — a terminal card can legitimately
    // hold one (e.g. a close-out skill dispatched on `done`).
    if (own.some(candidate => candidate.status === 'active')) return false;
    // With no active seat left, a card that has already reached a terminal stage
    // can never mint one for this role again, and its bindings are being revoked
    // out from under the run by terminal-stage cleanup. Treat the decision as
    // superseded so it stops retrying to MAX_ATTEMPTS as `session_unavailable`.
    const item = await this.#storage.get({ orgId: record.orgId, id: record.workItemId }).catch(() => null);
    if (item && workItemPhaseSemantics(await this.#boards.load(record), item)?.kind === 'terminal') return true;
    return own.some(
      revoked =>
        revoked.revokedAt !== null &&
        revoked.revokedAt.getTime() >= record.createdAt.getTime() &&
        bindings.some(
          successor =>
            successor.role !== role &&
            successor.status === 'active' &&
            successor.resourceId === revoked.resourceId &&
            successor.sessionId === revoked.sessionId &&
            successor.threadId === revoked.threadId &&
            successor.createdAt.getTime() >= revoked.revokedAt!.getTime(),
        ),
    );
  }

  async #requireOrPrepareBinding(
    record: FactoryDeferredDecisionRecord,
    role: string,
    expectedBindingId?: string,
  ): Promise<FactoryRunBindingRecord> {
    const binding = await this.#findBinding(record, role);
    if (expectedBindingId && binding?.id !== expectedBindingId) {
      return this.#sameRoleReplacement(record, role, expectedBindingId);
    }
    if (binding) {
      const session = await this.#controller.getSession(binding.sessionId);
      if (session) return binding;
    }
    if (!this.#prepareBinding) {
      throw new FactoryDispatchError(
        'session_unavailable',
        binding ? 'Bound Factory session not found.' : `No active Factory binding for role ${role}.`,
      );
    }
    const item = await this.#requireItem(record);
    try {
      await this.#prepareBinding({ record, item, role, expectedBindingId });
    } catch (error) {
      if (error instanceof FactoryRunBindingSupersededError) {
        if (expectedBindingId) return this.#sameRoleReplacement(record, role, expectedBindingId);
        throw new FactoryDecisionSuperseded();
      }
      throw error;
    }
    return this.#requireBinding(record, role);
  }

  async #sameRoleReplacement(
    record: FactoryDeferredDecisionRecord,
    role: string,
    expectedBindingId: string,
  ): Promise<FactoryRunBindingRecord> {
    const replacement = await this.#findBinding(record, role);
    if (
      !replacement ||
      replacement.id === expectedBindingId ||
      (await this.#roleSuperseded(record, role)) ||
      (await this.#decisionOvertaken(record, role))
    ) {
      throw new FactoryDecisionSuperseded();
    }
    if (!(await this.#controller.getSession(replacement.sessionId))) {
      throw new FactoryDispatchError('session_unavailable', 'Bound Factory session not found.');
    }
    return replacement;
  }

  async #findSession(
    binding: FactoryRunBindingRecord,
    owner: SessionOwner,
  ): Promise<BoundDispatcherSession | undefined> {
    const session = await this.#controller.getSession(binding.sessionId);
    if (!session) return undefined;
    await this.#switchThread(session, binding, owner);
    return session;
  }

  /**
   * The tool whose pauses the run answers itself: the exit tool of the card's phase, where the
   * board approves it without a person for this card. Any other pause waits for a person.
   */
  async #autoApprovedExitTool({
    orgId,
    factoryProjectId,
    workItemId,
  }: {
    orgId: string;
    factoryProjectId: string;
    workItemId: string | null;
  }): Promise<string | undefined> {
    const item = workItemId ? await this.#storage.get({ orgId, id: workItemId }) : null;
    return item ? autoApprovedExitTool(await this.#boards.load({ orgId, factoryProjectId }), item) : undefined;
  }

  /** Whether a run this dispatcher watches is about to approve `toolCallId` itself, so no person needs asking. */
  autoApproves(toolCallId: string): boolean {
    return this.#autoApproving.has(toolCallId);
  }

  /**
   * Whether a run is in flight on any of the card's active seats, as the board shows it: a run the
   * registry here holds on a seat's thread, whoever started it, or one live on another dispatcher.
   * A read-only probe: it never switches a session's thread.
   */
  async hasRunInFlightOnCard({
    orgId,
    factoryProjectId,
    workItemId,
  }: {
    orgId: string;
    factoryProjectId: string;
    workItemId: string;
  }): Promise<boolean> {
    const bindings = (await this.#storage.listRunBindings(orgId, factoryProjectId, workItemId)).filter(
      binding => binding.status === 'active',
    );
    const liveThreads = new Set(this.#controller.listActiveThreadRuns().map(active => active.threadId));
    for (const binding of bindings) {
      if (liveThreads.has(binding.threadId)) return true;
      const session = await this.#controller.getSession(binding.sessionId);
      if (session && (await this.#hasRunInFlight(session, binding))) return true;
    }
    return false;
  }

  /**
   * Stops the runs this process holds on the card's active seats, as a person's Stop does: the stop
   * is recorded on the seat first, so its run settles as stopped and isn't run again. A run another
   * process holds is left alone, and so is a session busy with another thread than the seat's.
   * `mayStop` says whether whoever asks may drive a seat's session; with one run they may not stop,
   * none is stopped. Answers whether any run was stopped.
   */
  async stopRunsOnCard(
    card: { orgId: string; factoryProjectId: string; workItemId: string },
    mayStop: (sessionId: string) => Promise<boolean> = async () => true,
  ): Promise<boolean> {
    const running: { sessionId: string; abort: () => void }[] = [];
    for (const binding of await this.#activeBindings(card)) {
      const session = await this.#controller.getSession(binding.sessionId);
      if (!session?.stream.isActive() || session.thread.getId() !== binding.threadId) continue;
      if (!(await mayStop(binding.sessionId))) return false;
      running.push({ sessionId: binding.sessionId, abort: () => session.abort() });
    }
    for (const run of running) {
      await this.#storage.requestRunBindingStop({ orgId: card.orgId, sessionId: run.sessionId, at: new Date() });
      run.abort();
    }
    return running.length > 0;
  }

  async #activeBindings(card: { orgId: string; factoryProjectId: string; workItemId: string }) {
    return (await this.#storage.listRunBindings(card.orgId, card.factoryProjectId, card.workItemId)).filter(
      binding => binding.status === 'active',
    );
  }

  /**
   * Whether a run is in flight on `binding`: live here, or live on another dispatcher. An open-run
   * entry with nothing live behind it is an orphan of a dead process and does not count. Reads the
   * binding's own thread, which the session may have switched away from.
   */
  async #hasRunInFlight(session: BoundDispatcherSession, binding: FactoryRunBindingRecord): Promise<boolean> {
    const open = this.#openRuns
      ? (await listThreadOpenRuns(session, this.#openRuns, binding.threadId)).filter(
          entry => entry.bindingId === binding.id,
        )
      : [];
    if (open.some(entry => isOpenRunLiveElsewhere(entry, this.#ownerId))) return true;
    // A run with no ledger entry (one the dispatcher didn't record) is still live here.
    return this.#controller.listActiveThreadRuns().some(active => active.threadId === binding.threadId);
  }

  /**
   * Waits for the run in flight on `binding` to end, so a kickoff never overlaps it. With
   * `afterOwnMove`, a run live here on the binding's thread is waited on whoever started it: the
   * agent that moved the card may still be running under the role it had before the move, with
   * that role's tools, and the next phase's kickoff must start a fresh run with its own.
   */
  async #waitForOpenRun(
    session: BoundDispatcherSession,
    binding: FactoryRunBindingRecord,
    label: string,
    afterOwnMove: boolean,
  ) {
    const runStillActive = () =>
      this.#controller.listActiveThreadRuns().some(active => active.threadId === binding.threadId);
    // Only a *live* run on this binding can be duplicated by a second
    // kickoff, so that is the only thing worth waiting on. The open-run
    // ledger is shared by every replica, but the run registry is local, so
    // an entry with nothing live here is one of two things:
    //  - live on another replica (fresh heartbeat from another owner):
    //    hand the decision back to retry, since that owner will clear the
    //    entry and only it can observe the run end;
    //  - an orphan (stale or missing heartbeat): the run died with its
    //    process and no `agent_end` will ever clear it. Waiting would
    //    wedge the binding for good; the next observed run end sweeps it.
    while (true) {
      const openRun = watchRun(session, {
        timeoutMs: this.#skillCompletionObservationTimeoutMs,
        label,
        runStillActive,
      });
      try {
        const open = this.#openRuns
          ? (await listSessionOpenRuns(session, this.#openRuns)).filter(entry => entry.bindingId === binding.id)
          : [];
        const waitsOnLiveRun = afterOwnMove && runStillActive();
        if (open.length === 0 && !waitsOnLiveRun) break;
        if (!waitsOnLiveRun && open.some(entry => isOpenRunLiveElsewhere(entry, this.#ownerId))) {
          throw new FactoryDispatchError(
            'session_unavailable',
            `Factory binding ${binding.id} has a run in flight on another dispatcher.`,
          );
        }
        if (!runStillActive()) break;
        if (!(await openRun.wait())) break;
      } finally {
        openRun.close();
      }
      await waitForSessionRunAudit(session);
    }
  }

  /**
   * The runs of this decision's deliveries (a kickoff, its retries and resumes) that died with their worker: still
   * open on the ledger, but heartbeating nowhere and not running here. A run that ended normally
   * left the ledger when its end was observed, so an entry that outlived its owner never finished.
   */
  async #interruptedRuns(
    session: BoundDispatcherSession,
    binding: FactoryRunBindingRecord,
    decisionId: string,
    runStillActive: () => boolean,
  ): Promise<FactoryOpenRun[]> {
    if (runStillActive() || !this.#openRuns) return [];
    const openRuns = this.#openRuns;
    const open = (await listThreadOpenRuns(session, openRuns, binding.threadId)).filter(
      entry =>
        entry.bindingId === binding.id &&
        (entry.kickoffId === decisionId || entry.kickoffId.startsWith(`${decisionId}:`)) &&
        !isOpenRunLiveElsewhere(entry, this.#ownerId),
    );
    // A run whose end is recorded finished; it stays on the ledger only until its end is audited.
    const ended = await Promise.all(open.map(async entry => Boolean((await openRuns.get(entry.kickoffId))?.end)));
    return open.filter((_, index) => !ended[index]);
  }

  async #requireSession(binding: FactoryRunBindingRecord, owner: SessionOwner): Promise<BoundDispatcherSession> {
    const session = await this.#findSession(binding, owner);
    if (!session) throw new FactoryDispatchError('session_unavailable', 'Bound Factory session not found.');
    return session;
  }

  // Switching subscribes to the thread, which resolves memory and model
  // credentials, so it always runs as the session owner.
  async #switchThread(
    session: BoundDispatcherSession,
    binding: FactoryRunBindingRecord,
    owner: SessionOwner,
  ): Promise<void> {
    if (session.thread.requireId() === binding.threadId) return;
    const requestContext = factoryRequestContext({ session, binding, userId: owner.userId, orgId: owner.orgId });
    await session.thread.switch({ threadId: binding.threadId, requestContext });
  }

  async #withBindingSkillRun(bindingId: string, effect: () => Promise<void>): Promise<void> {
    const previous = this.#bindingSkillRuns.get(bindingId);
    const run = (previous ?? Promise.resolve()).catch(() => {}).then(effect);
    this.#bindingSkillRuns.set(bindingId, run);
    try {
      await run;
    } finally {
      if (this.#bindingSkillRuns.get(bindingId) === run) this.#bindingSkillRuns.delete(bindingId);
    }
  }

  async #withLease(
    renew: (leaseExpiresAt: Date) => Promise<unknown | null>,
    effect: () => Promise<void>,
  ): Promise<void> {
    let renewalFailure: unknown;
    let renewal = Promise.resolve();
    const timer = setInterval(
      () => {
        renewal = renewal.then(async () => {
          try {
            const renewed = await renew(new Date(Date.now() + LEASE_MS));
            if (!renewed) renewalFailure = new Error('Factory dispatch lease was lost during execution.');
          } catch (error) {
            renewalFailure = error;
          }
        });
      },
      Math.floor(LEASE_MS / 3),
    );
    timer.unref?.();
    try {
      await effect();
      await renewal;
      if (renewalFailure) throw renewalFailure;
    } finally {
      clearInterval(timer);
      await renewal;
    }
  }

  /** Keep this process's claim on an open run fresh for as long as it is watching the run. */
  async #withOpenRunHeartbeat<T>(kickoffId: string, effect: () => Promise<T>): Promise<T> {
    const openRuns = this.#openRuns;
    if (!this.#audit || !openRuns) return effect();
    const timer = setInterval(
      () => void heartbeatSessionOpenRun(openRuns, { kickoffId, ownerId: this.#ownerId }),
      Math.floor(FACTORY_OPEN_RUN_STALE_MS / 3),
    );
    timer.unref?.();
    try {
      return await effect();
    } finally {
      clearInterval(timer);
    }
  }

  /**
   * An unreadable stop counts as a stop: retrying would clear the marker and restart a run a person
   * may have just stopped, while a wrongly settled run only leaves the card idle until started again.
   */
  async #runStopRequested(orgId: string, bindingId: string): Promise<boolean> {
    try {
      return await this.#storage.runBindingStopRequested({ orgId, bindingId });
    } catch (error) {
      console.warn(
        `[factory] could not read the stop request for binding ${bindingId}; treating the run as stopped:`,
        error,
      );
      return true;
    }
  }

  /**
   * Settle a watched run; when it fails terminally, tell the item's followers.
   * A retryable failure says nothing, since the retry reports. How a run that
   * ran ends (done, blocked, an error) is reported by the session's own
   * listener; this covers failures no run end shows. The reporter skips
   * recipients that already have a final report from this run, and never
   * throws, so reporting can't change the decision's outcome.
   */
  async #reportingRunEnd(
    {
      binding,
      startedBy,
      since,
      attempts,
      superseded,
    }: {
      binding: FactoryRunBindingRecord;
      startedBy: string;
      since: Date;
      attempts: number;
      superseded?: () => Promise<boolean>;
    },
    settle: () => Promise<void>,
  ): Promise<void> {
    try {
      await settle();
    } catch (error) {
      const reportRunEnd = this.#reportRunEnd;
      if (
        reportRunEnd &&
        !(error instanceof RunEndedInError) &&
        !(error instanceof FactoryDecisionSuperseded) &&
        !(await superseded?.())
      ) {
        const failureCode = factoryDispatchFailureCode(error);
        if (isTerminalFailure(attempts, failureCode)) {
          void reportRunEnd({
            orgId: binding.orgId,
            factoryProjectId: binding.factoryProjectId,
            workItemId: binding.workItemId,
            role: binding.role,
            sender: { sessionId: binding.sessionId, threadId: binding.threadId, userId: startedBy },
            since,
            outcome: { status: 'failed', failureCode, reason: sanitizeDispatchError(error) },
          }).catch(reportError => {
            console.warn(`[factory] run-end report failed for binding ${binding.id}:`, reportError);
          });
        }
      }
      throw error;
    }
  }

  async #recordRunStart(
    session: BoundDispatcherSession,
    binding: FactoryRunBindingRecord,
    kickoffId: string,
    approvedBy: string | undefined,
    observedEnd: ReturnType<typeof watchRun>['endReason'],
    workItemName: string | undefined,
  ): Promise<void> {
    if (!this.#audit || !this.#openRuns) return;
    const humanApproved = isHumanActorId(approvedBy);
    await recordSessionRunStart(session, {
      audit: this.#audit,
      openRuns: this.#openRuns,
      actorType: humanApproved ? 'human' : 'system',
      observedEnd,
      run: {
        kickoffId,
        ownerId: this.#ownerId,
        heartbeatAt: Date.now(),
        bindingId: binding.id,
        role: binding.role,
        startedBy: humanApproved ? approvedBy : 'factory-rule-dispatcher',
        orgId: binding.orgId,
        factoryProjectId: binding.factoryProjectId,
        workItemId: binding.workItemId,
        workItemName,
        sessionId: binding.sessionId,
        threadId: binding.threadId,
        branch: binding.branch,
      },
    });
  }

  /**
   * Whether the decision that queued this kickoff re-entered its phase, so the run continues the
   * session's work. A host keys its kickoff by the decision's id or by its idempotency key.
   */
  async #kickoffResumes(record: FactoryPendingStartRecord, workItemId: string): Promise<boolean> {
    const decisions = await this.#storage.listDeferredDecisions(record.orgId, record.factoryProjectId, { workItemId });
    const queued = decisions.find(
      decision => decision.id === record.kickoffKey || decision.idempotencyKey === record.kickoffKey,
    );
    return (queued?.decision as { resume?: unknown } | undefined)?.resume === true;
  }

  async #dispatchPendingStart(record: FactoryPendingStartRecord, now: Date): Promise<void> {
    let hosted = false;
    let seat: FactoryCardSeat | undefined;
    try {
      await this.#withLease(
        async leaseExpiresAt =>
          this.#storage.renewPendingStartLease(leaseIdentity(record, this.#ownerId), leaseExpiresAt),
        async () => {
          if (record.message === null) return;
          const binding = await this.#storage.findRunBindingById({
            orgId: record.orgId,
            factoryProjectId: record.factoryProjectId,
            id: record.bindingId,
          });
          if (binding?.status !== 'active') {
            throw new FactoryDispatchError(
              'session_unavailable',
              'Prepared Factory binding is unavailable or revoked.',
            );
          }
          seat = {
            orgId: record.orgId,
            factoryProjectId: record.factoryProjectId,
            workItemId: binding.workItemId,
            role: binding.role,
          };
          const item = await this.#storage.get({ orgId: record.orgId, id: binding.workItemId });
          // Wake runs build the Factory workspace under the authenticated session owner.
          const startedBy = item?.sessions[binding.role]?.startedBy;
          if (!item || !startedBy) throw new Error(`Factory binding ${binding.id} has no authenticated session owner.`);
          if (this.#executePhaseKickoff) {
            // Every claim counts an attempt, so past the first one an earlier attempt may have called the
            // executor and a stop on the binding can be about that run; clearing it would undo the stop.
            if (record.attempts <= 1) {
              await this.#storage.clearRunBindingStopRequest({ orgId: record.orgId, bindingId: binding.id });
            } else if (await this.#storage.runBindingStopRequested({ orgId: record.orgId, bindingId: binding.id })) {
              console.warn(
                `[factory] not replaying kickoff ${record.kickoffKey} on binding ${binding.id}: a stop was requested after an earlier attempt.`,
              );
              throw new FactoryRunStopped();
            }
            const ping = record.attempts > 1 ? await this.#noOutcomePing(record, item.id) : undefined;
            const receipt = await this.#executePhaseKickoff({
              record,
              binding,
              item,
              startedBy,
              resume: record.attempts > 1 || (await this.#kickoffResumes(record, binding.workItemId)),
              ...(ping ? { ping } : {}),
            });
            hosted = true;
            if (!('runId' in receipt ? receipt.runId : receipt.notificationId)) {
              throw new Error('Factory phase executor did not return a durable receipt.');
            }
            return;
          }
          await this.#primeCredentials?.({ orgId: record.orgId, userId: startedBy });
          const session = await this.#requireSession(binding, { userId: startedBy, orgId: record.orgId });
          const requestContext = factoryRequestContext({
            session,
            binding,
            userId: startedBy,
            orgId: record.orgId,
          });
          // The run's own verdict, not the delivery's: a kickoff delivered
          // into a run that is already terminating is consumed without
          // execution, and completing the pending start on the delivery ack
          // alone strands the card with a success ledger entry.
          const since = new Date();
          const stopRequested = () => this.#runStopRequested(record.orgId, binding.id);
          const run = watchRun(session, {
            timeoutMs: this.#skillCompletionObservationTimeoutMs,
            autoApprovedTool: await this.#autoApprovedExitTool({ ...record, workItemId: binding.workItemId }),
            autoApproving: this.#autoApproving,
            requestContext,
            label: 'Factory kickoff run',
            runStillActive: () =>
              this.#controller.listActiveThreadRuns().some(active => active.threadId === binding.threadId),
            stopRequested,
          });
          // The signals that carried the kickoff itself. A send answered while the thread is busy
          // carries only a summary of it, and core keeps the kickoff pending for a later delivery.
          const kickoffSignalIds = new Set<string>();
          /**
           * Sends the kickoff. Every send uses the same dedupe key: a kickoff core still holds pending
           * takes the resend as its own delivery, where a new key would add a second kickoff beside it.
           */
          const sendKickoff = async () => {
            await this.#storage.clearRunBindingStopRequest({ orgId: record.orgId, bindingId: binding.id });
            return awaitNotification(async () => {
              // A run that ended before this send cannot be the kickoff's, so its end is not kept.
              run.arm();
              const sent = await session.sendNotificationSignal(
                {
                  source: 'factory',
                  kind: 'run-kickoff',
                  summary: record.message!,
                  priority: 'high',
                  payload: { message: record.message },
                  sourceId: record.id,
                  dedupeKey: `factory-kickoff:${record.kickoffKey}`,
                  metadata: { [FACTORY_KICKOFF_METADATA_KEY]: record.kickoffKey },
                },
                { ifActive: { behavior: 'deliver' }, ifIdle: { behavior: 'wake' }, requestContext },
              );
              if (sent.record.deliveredSignalId) kickoffSignalIds.add(sent.record.deliveredSignalId);
              return sent;
            }, true);
          };
          const signals = watchSignals(session);
          /** Where the run that took this attempt's kickoff signal stands. */
          const kickoffRun = () => signals.runOf(kickoffSignalIds);
          try {
            let settled = await sendKickoff();
            // `deliver` is the answer for a kickoff that joined a run in flight, for one a run
            // that just ended took as the thread's next turn, and for a busy thread that got
            // only a summary. Another run can start while the previous one is finishing, so
            // follow every run boundary until a run takes the kickoff or a send wakes the session.
            while (settled?.action === 'deliver') {
              const sentAsSignal = kickoffSignalIds.size > 0;
              if (!(await run.wait(sentAsSignal ? KICKOFF_HANDOVER_CHECK_MS : undefined))) {
                throw new Error(
                  sentAsSignal
                    ? 'Factory kickoff was sent and no run took it.'
                    : 'Factory kickoff is waiting on a run that has not ended.',
                );
              }
              // Read at every run end, the kickoff run's included: a stop that aborts a run already
              // failing ends it in `error`, and settling on that error would retry what was stopped.
              // Armed first, so the end of a run that starts during the read is not missed.
              const taken = kickoffRun();
              if (!taken) run.arm();
              if (await stopRequested()) throw new FactoryRunStopped();
              if (taken) break;
              // Core already sent the kickoff as a signal, and the run that just ended hands it to
              // the thread's next turn. Sending again would prompt the agent twice; if no run takes
              // it, `run.wait()` fails the attempt and the retry sends it.
              if (sentAsSignal) continue;
              settled = await sendKickoff();
            }
            // An end observed before the kickoff's run began is another run's verdict.
            if (kickoffRun() === 'in-flight' && run.endReason()) run.arm();
            await this.#recordRunStart(
              session,
              binding,
              `factory-kickoff:${record.kickoffKey}:${record.attempts}`,
              startedBy,
              run.endReason,
              item?.title,
            );
            await this.#reportingRunEnd({ binding, startedBy, since, attempts: record.attempts }, () => run.settle());
          } finally {
            signals.close();
            run.close();
          }
        },
      );
      const identity = leaseIdentity(record, this.#ownerId);
      // A hosted run ends outside this process, and its host tells the board engine how. A run that
      // already ended in failure may have had its kickoff opened again while it was leased here.
      if (hosted) {
        await this.#storage.completePendingStart(identity, new Date());
        return;
      }
      const completed = await this.#storage.completePendingStart(identity, new Date());
      if (!completed) throw new Error('Factory kickoff lease was lost before completion.');
    } catch (error) {
      // The stop is about a run this kickoff started, on this attempt or an earlier one; retrying would undo it.
      if (error instanceof FactoryRunStopped) {
        await this.#storage.completePendingStart(leaseIdentity(record, this.#ownerId), new Date());
        return;
      }
      const failureCode = factoryDispatchFailureCode(error);
      const verdict = seat ? await this.#reportKickoffFailed(seat, record, failureCode) : undefined;
      await this.#storage.failPendingStart({
        ...leaseIdentity(record, this.#ownerId),
        now: new Date(),
        availableAt: verdict && 'retryAt' in verdict ? verdict.retryAt : retryAt(now, record.attempts),
        lastError: sanitizeDispatchError(error),
        failureCode,
        terminal: verdict ? !('retryAt' in verdict) : isTerminalFailure(record.attempts, failureCode),
      });
    }
  }
}

export const FACTORY_DISPATCH_CONSTANTS = {
  leaseMs: LEASE_MS,
  pollMs: POLL_MS,
  batchSize: BATCH_SIZE,
  maxAttempts: MAX_ATTEMPTS,
  maxErrorLength: MAX_ERROR_LENGTH,
  maxBackoffMs: MAX_BACKOFF_MS,
  skillCompletionObservationTimeoutMs: SKILL_COMPLETION_OBSERVATION_TIMEOUT_MS,
  runRegistryHeartbeatMs: RUN_REGISTRY_HEARTBEAT_MS,
  openRunStaleMs: FACTORY_OPEN_RUN_STALE_MS,
  maxInFlight: MAX_IN_FLIGHT,
  reviewStatusTimeoutMs: REVIEW_STATUS_TIMEOUT_MS,
} as const;
