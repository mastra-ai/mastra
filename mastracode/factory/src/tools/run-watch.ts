import type { AgentControllerEvent, SessionBeforeAgentEndListener } from '@mastra/core/agent-controller';
import { toPersistedErrorIdentity } from '@mastra/core/error';

import type { FactoryRunOutcome } from './reports.js';

type RunEndReason = Extract<AgentControllerEvent, { type: 'agent_end' }>['reason'];
type StartedMessage = Extract<AgentControllerEvent, { type: 'message_start' }>['message'];

/** Signal metadata key the dispatcher puts on a kickoff, so the run that takes it is reported as a stage's end. */
export const FACTORY_KICKOFF_METADATA_KEY = 'factoryKickoff';

function isKickoff(message: StartedMessage): boolean {
  const signal = message.content?.metadata?.signal as { metadata?: Record<string, unknown> } | undefined;
  return signal?.metadata?.[FACTORY_KICKOFF_METADATA_KEY] !== undefined;
}

/**
 * Whether a bare yes or no is all a paused tool needs to carry on: its resume data is an
 * object whose `action` is `approved` or `rejected`, and nothing else is required. A
 * question to the person (free text, a choice, a decision plus a required detail) does
 * not fit, and is answered in the session itself.
 */
export function resumesOnDecision(resumeSchema: string | undefined): boolean {
  if (!resumeSchema) return false;
  try {
    const schema = JSON.parse(resumeSchema) as { properties?: { action?: { enum?: unknown } }; required?: unknown };
    const actions = schema.properties?.action?.enum;
    const required = Array.isArray(schema.required) ? schema.required : [];
    return (
      Array.isArray(actions) &&
      actions.includes('approved') &&
      actions.includes('rejected') &&
      required.every(field => field === 'action')
    );
  } catch {
    return false;
  }
}

/** What a run stopped on: a tool waiting for an answer, or one waiting for approval. */
export interface ParkedTool {
  toolName: string;
  toolCallId: string;
  /** The call has not run yet, and waits for a person to allow it. */
  approval: boolean;
  /** The tool paused itself, and a bare yes or no is all it needs to carry on. */
  decision?: boolean;
}

export interface RunReportSession {
  subscribe(listener: (event: AgentControllerEvent) => void): () => void;
  onBeforeAgentEnd?(listener: SessionBeforeAgentEndListener): () => void;
}

/** Reports one run's end; `since` is when the run's window opened, `run` the run that ended, when known. Should not throw. */
export type SessionRunEndReport = (outcome: FactoryRunOutcome, since: Date, run?: { id: string }) => Promise<void>;

/** Told when the run holds a tool call for approval; the run stays open meanwhile. */
export type SessionApprovalReport = (request: { toolName: string; toolCallId: string; args: unknown }) => Promise<void>;

/** How core's `agent_end.abortReason` says an observational-memory failure stopped the run. */
export const MEMORY_FAILURE_ABORT_REASON = 'memory-failure';

/** How much of a run's error message a `failed` report quotes. */
const ERROR_MESSAGE_LENGTH = 400;

/**
 * Report every run end of a session, however the run started: the board, a
 * typed message, a wake, or a run after a restart. Attached to each Factory
 * session when it is created, so it outlives any one start. A run someone
 * stopped or steered says nothing, and its window carries into the next run,
 * so reports the agent made in it still count. A run that only carried a note
 * is treated the same way: core broadcasts a signal saved to an idle thread
 * (the stage-transition note sent ahead of a kickoff) as a run with no model step.
 * A completed run that took a board kickoff is reported as `boardStarted`.
 * Each report names the run that ended when core gives its id, so the
 * processes holding the session send a finished run's report once.
 */
export function observeSessionRunReports(
  session: RunReportSession,
  report: SessionRunEndReport,
  {
    onApprovalRequested,
    answersItself,
  }: {
    onApprovalRequested?: SessionApprovalReport;
    /** Whether the Factory answers this paused call without a person, so its run carries on and nobody needs telling. */
    answersItself?: (toolCallId: string) => boolean;
  } = {},
): () => void {
  let parked: ParkedTool | undefined;
  let lastError: string | undefined;
  let noted = false;
  let worked = false;
  let kickoff = false;
  let since = new Date();
  const settle = (work: Promise<void>) =>
    work.catch(error => {
      console.warn('[Factory reports] Unable to report on a session run.', error);
    });
  // The approval notice of a held call, while it is still going out, so the run's end can be
  // reported after the person has been told of the gate rather than racing that telling.
  const notices = new Map<string, Promise<void>>();
  // Core hands the before-listeners the same `agent_end` object it then emits, so the event
  // finds its run even when two run ends interleave.
  const endingRuns = new WeakMap<object, string>();
  const stopRunIds = session.onBeforeAgentEnd?.((event, { runId }) => {
    if (runId) endingRuns.set(event, runId);
  });
  const unsubscribe = session.subscribe(event => {
    if (event.type === 'agent_start') {
      // Saving a signal also emits its message outside any run, so one seen before this run
      // started says nothing about it.
      noted = false;
      worked = false;
      return;
    }
    if (event.type === 'message_start') {
      if (event.message.role === 'signal') {
        noted = true;
        if (isKickoff(event.message)) kickoff = true;
      } else if (event.message.role === 'assistant') worked = true;
      return;
    }
    if (event.type === 'usage_update' || event.type === 'tool_start' || event.type === 'tool_end') {
      worked = true;
      return;
    }
    if (event.type === 'tool_suspended' || event.type === 'tool_approval_required') {
      parked = {
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        approval: event.type === 'tool_approval_required',
        ...(event.type === 'tool_suspended' && resumesOnDecision(event.resumeSchema) ? { decision: true } : {}),
      };
      // An approval gate holds the run open, so it is announced now, not at the run's end.
      if (event.type === 'tool_approval_required' && onApprovalRequested) {
        const { toolCallId } = event;
        const notice = settle(onApprovalRequested({ toolName: event.toolName, toolCallId, args: event.args }));
        notices.set(toolCallId, notice);
        void notice.then(() => {
          // A newer notice for the same call owns the entry now.
          if (notices.get(toolCallId) === notice) notices.delete(toolCallId);
        });
      }
      return;
    }
    if (event.type === 'error') {
      lastError = toPersistedErrorIdentity(event.error).reason ?? event.error?.message;
      return;
    }
    if (event.type === 'tool_suspension_cancelled' && parked?.toolCallId === event.toolCallId) {
      parked = undefined;
      return;
    }
    if (event.type !== 'agent_end') return;
    const runId = endingRuns.get(event);
    const outcome = runOutcome(event.reason, parked, lastError, event.abortReason);
    const noteOnly = noted && !worked;
    const boardStarted = kickoff;
    parked = undefined;
    lastError = undefined;
    noted = false;
    worked = false;
    kickoff = false;
    if (!outcome) return;
    if (outcome.status === 'done' && noteOnly) return;
    // Not an end: the Factory answers the call and the same run carries on in its window, kickoff included.
    if (outcome.status === 'blocked' && outcome.toolCallId && answersItself?.(outcome.toolCallId)) {
      kickoff = boardStarted;
      return;
    }
    // Move the window now, so a run that starts before this report settles is judged on its own;
    // reports made up to the end, including its last millisecond, belong to the run that ended.
    const runSince = since;
    since = new Date(Date.now() + 1);
    const ended = outcome.status === 'done' && boardStarted ? { ...outcome, boardStarted: true } : outcome;
    const tell = () => settle(runId ? report(ended, runSince, { id: runId }) : report(ended, runSince));
    // A held call's notice already tells the follower of the gate and wakes them. Reporting the
    // run's end after it keeps that to one telling, while a notice that failed still ends in the
    // report rather than leaving the follower unwoken.
    const held = outcome.status === 'blocked' && outcome.approval ? outcome.toolCallId : undefined;
    const notice = held ? notices.get(held) : undefined;
    if (held) notices.delete(held);
    if (notice) void notice.then(tell);
    else void tell();
  });
  return () => {
    unsubscribe();
    stopRunIds?.();
  };
}

/**
 * `null` for an aborted run: someone stopped or steered it, which is not an outcome. A run
 * that a memory-model failure stopped did not end by anyone's choice, so it failed.
 */
export function runOutcome(
  reason: RunEndReason,
  parked: ParkedTool | undefined,
  errorMessage?: string,
  abortReason?: string,
): FactoryRunOutcome | null {
  if (reason === 'aborted' && abortReason === MEMORY_FAILURE_ABORT_REASON) reason = 'error';
  switch (reason) {
    case 'error': {
      const message = errorMessage?.trim();
      return {
        status: 'failed',
        reason: message
          ? `the run ended in error: ${message.slice(0, ERROR_MESSAGE_LENGTH)}`
          : 'the run ended in error.',
      };
    }
    case 'aborted':
      return null;
    case 'suspended':
      return {
        status: 'blocked',
        ...(parked
          ? {
              toolName: parked.toolName,
              toolCallId: parked.toolCallId,
              ...(parked.approval ? { approval: true } : {}),
              ...(parked.decision ? { decision: true } : {}),
            }
          : {}),
      };
    default:
      return { status: 'done' };
  }
}

/**
 * The reports of a session's runs, for a session whose card's board engine is told when a run
 * waits on a person. The engine may take the card's other inputs first, so nothing waits on that
 * telling: the person hears of the wait, and the run's end is reported, without it.
 */
export function reportsTellingOfWaits({
  reportRunEnd,
  notifyApproval,
  runPaused,
  answersItself,
}: {
  reportRunEnd: SessionRunEndReport;
  notifyApproval: SessionApprovalReport;
  /** Tells the board engine that the session's run waits for a person's answer. */
  runPaused: () => Promise<void>;
  answersItself: (toolCallId: string) => boolean;
}): { report: SessionRunEndReport; onApprovalRequested: SessionApprovalReport } {
  const paused = () =>
    void (async () => runPaused())().catch(error => {
      console.warn('[Factory] Unable to tell the board engine a session waits for approval.', error);
    });
  return {
    report: async (outcome, since, run) => {
      const reported = reportRunEnd(outcome, since, run);
      if (outcome.status === 'blocked' && (outcome.approval || outcome.decision)) paused();
      await reported;
    },
    onApprovalRequested: async request => {
      const notified = notifyApproval(request);
      // A call Factory answers itself waits on nobody.
      if (!answersItself(request.toolCallId)) paused();
      await notified;
    },
  };
}
