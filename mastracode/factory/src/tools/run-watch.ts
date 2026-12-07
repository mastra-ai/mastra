import type { AgentControllerEvent, SessionBeforeAgentEndListener } from '@mastra/core/agent-controller';
import { toPersistedErrorIdentity } from '@mastra/core/error';
import type { MastraDBMessage } from '@mastra/core/memory';

import type { FactoryRunOutcome } from './reports.js';

type RunEndReason = Extract<AgentControllerEvent, { type: 'agent_end' }>['reason'];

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
  /** Called before each run's `agent_end`, with the id of the run that is ending. */
  onBeforeAgentEnd(listener: SessionBeforeAgentEndListener): () => void;
  run: { getRunId(): string | null };
  thread: { listActiveMessages(options?: { limit?: number }): Promise<MastraDBMessage[]> };
}

/** How far back a run end reads the thread for the signals that run took in. */
const RUN_MESSAGES_SCAN = 100;

/**
 * The signals stored for the run that started at `startedAt`: those after the last other
 * message from before it started. A run on another worker streams its end to this process,
 * not the signals it took in, but it stores them in the thread.
 */
export async function storedRunSignalIds(session: RunReportSession, startedAt: Date): Promise<string[]> {
  const messages = await session.thread.listActiveMessages({ limit: RUN_MESSAGES_SCAN });
  const before = messages.findLastIndex(
    message => message.role !== 'signal' && new Date(message.createdAt).getTime() < startedAt.getTime(),
  );
  return messages.slice(before + 1).flatMap(message => (message.role === 'signal' ? [message.id] : []));
}

/**
 * The run that ended. `id` is the run's own id, the same on every process and across an
 * approval resume or a recovered run. `startedAt` is when this process saw the run start.
 */
export interface EndedRun {
  id?: string;
  startedAt: Date;
  /** The ids of the signals the run took in: the one that woke it and any delivered while it ran. */
  signalIds?: string[];
}

/** Reports one run's end. Should not throw. */
export type SessionRunEndReport = (outcome: FactoryRunOutcome, run: EndedRun) => Promise<void>;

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
 * stopped or steered says nothing. Each end names its run by id, so whether
 * that run was already reported is a lookup, not a guess from timing.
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
  /** The session's run, from its start to its end: a session runs one at a time. */
  let current: { id: string; startedAt: Date; signalIds: Set<string> } | undefined;
  const settle = (work: Promise<void>) =>
    void work.catch(error => {
      console.warn('[Factory reports] Unable to report on a session run.', error);
    });
  const unsubscribe = session.subscribe(event => {
    if (event.type === 'agent_start') {
      const runId = session.run.getRunId();
      // A run resumed after an approval starts again under the same id and keeps what it had.
      if (runId && current?.id !== runId) current = { id: runId, startedAt: new Date(), signalIds: new Set() };
      return;
    }
    if (event.type === 'message_start' && event.message.role === 'signal') {
      current?.signalIds.add(event.message.id);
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
        settle(onApprovalRequested({ toolName: event.toolName, toolCallId: event.toolCallId, args: event.args }));
      }
      return;
    }
    if (event.type === 'error') {
      lastError = toPersistedErrorIdentity(event.error).reason ?? event.error?.message;
      return;
    }
    if (event.type === 'tool_suspension_cancelled' && parked?.toolCallId === event.toolCallId) {
      parked = undefined;
    }
  });
  // The end is read before `agent_end` goes out: core names the ending run there, while the
  // session may already track the next run by the time `agent_end` is emitted.
  const unhook = session.onBeforeAgentEnd((event, { runId }) => {
    const outcome = runOutcome(event.reason, parked, lastError, event.abortReason);
    parked = undefined;
    lastError = undefined;
    const seen = runId && current?.id === runId ? current : undefined;
    // A parked run carries on under the same id once it is answered.
    if (seen && event.reason !== 'suspended') current = undefined;
    if (!outcome) return;
    // Not an end: the Factory answers the call and the same run carries on.
    if (outcome.status === 'blocked' && outcome.toolCallId && answersItself?.(outcome.toolCallId)) return;
    // Reported anyway: nothing can tell whether this run was reported, and silence is the worse mistake.
    if (!runId) console.warn('[Factory reports] A session run ended without a run id; reporting it unchecked.');
    settle(
      (async () => {
        const signalIds = new Set(seen?.signalIds);
        if (seen) {
          const stored = await storedRunSignalIds(session, seen.startedAt).catch(error => {
            console.warn("[Factory reports] Unable to read the run's signals; reporting with those seen here.", error);
            return [];
          });
          for (const id of stored) signalIds.add(id);
        }
        await report(outcome, {
          ...(runId ? { id: runId } : {}),
          startedAt: seen?.startedAt ?? new Date(),
          ...(seen ? { signalIds: [...signalIds] } : {}),
        });
      })(),
    );
  });
  return () => {
    unsubscribe();
    unhook();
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
    report: async (outcome, run) => {
      const reported = reportRunEnd(outcome, run);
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
