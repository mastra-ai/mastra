/**
 * Reports from sessions doing the work back to whoever follows it: a side
 * session's origin, or every subscriber of a work item. The agent reports with
 * `factory_message_origin`; when a run ends without one, the run-end backstop
 * sends it, so each run produces exactly one final report per recipient.
 */

import { isHumanActorId } from '@internal/factory-contract';
import type {
  NotificationPriority,
  NotificationsStorage,
  SendNotificationSignalInput,
} from '@mastra/core/notifications';

import type { SourceControlSessionLookup } from '../session/factory-session.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { workItemNumber } from '../work-items/card-number.js';
import { FACTORY_SESSION_NOTIFICATION_SOURCE } from './deliver.js';
import type { FactoryDeliveryResult, FactoryDeliveryTarget } from './deliver.js';
import type { EndedRun } from './run-watch.js';

export type FactoryReportStatus = 'progress' | 'blocked' | 'done' | 'failed';

/** How each report status travels. Final reports never coalesce, so a later report can't overwrite them. */
export const FACTORY_REPORT_FORMS: Record<
  FactoryReportStatus | 'report',
  { kind: string; priority: NotificationPriority; coalesce: boolean }
> = {
  failed: { kind: 'failed', priority: 'urgent', coalesce: false },
  blocked: { kind: 'blocked', priority: 'urgent', coalesce: false },
  done: { kind: 'done', priority: 'high', coalesce: false },
  progress: { kind: 'progress', priority: 'low', coalesce: true },
  // Not `message`: only messages can be answered, so a report can't start a reply loop.
  report: { kind: 'report', priority: 'high', coalesce: false },
};

/** How many recent `factory-session` notifications on a recipient thread the final-report check reads. */
const FINAL_REPORT_SCAN = 100;

export interface FactoryReportSender {
  sessionId: string;
  threadId: string;
  userId: string;
}

export type FactoryReportDeliver = (
  target: FactoryDeliveryTarget,
  notification: Omit<SendNotificationSignalInput, 'source'>,
  options?: { onlyIfLive?: boolean },
) => Promise<FactoryDeliveryResult>;

export interface FactoryReporting {
  deliver: FactoryReportDeliver;
  notifications: Pick<NotificationsStorage, 'listNotifications'>;
}

/** The reports `senderSessionId` put on the recipient thread during run `runId`, newest first. */
export async function reportsOfRun(
  notifications: FactoryReporting['notifications'],
  { senderSessionId, recipientThreadId, runId }: { senderSessionId: string; recipientThreadId: string; runId: string },
) {
  const records = await notifications.listNotifications({
    threadId: recipientThreadId,
    source: FACTORY_SESSION_NOTIFICATION_SOURCE,
    limit: FINAL_REPORT_SCAN,
  });
  return records.filter(
    record => record.attributes?.['from-session'] === senderSessionId && record.attributes?.run === runId,
  );
}

/** A report's status: its kind, or for a reply, the status it carries. */
function reportStatus(record: Awaited<ReturnType<typeof reportsOfRun>>[number]): string | undefined {
  if (record.kind !== 'reply') return record.kind;
  const status = record.attributes?.status;
  return typeof status === 'string' ? status : undefined;
}

/** The newest report `senderSessionId` put on the recipient thread. */
async function lastReport(
  notifications: FactoryReporting['notifications'],
  { senderSessionId, recipientThreadId }: { senderSessionId: string; recipientThreadId: string },
) {
  const records = await notifications.listNotifications({
    threadId: recipientThreadId,
    source: FACTORY_SESSION_NOTIFICATION_SOURCE,
    limit: FINAL_REPORT_SCAN,
  });
  return records
    .filter(record => record.attributes?.['from-session'] === senderSessionId)
    .reduce<(typeof records)[number] | undefined>(
      (newest, record) => (!newest || reportedAt(record) > reportedAt(newest) ? record : newest),
      undefined,
    );
}

/**
 * When a report last said something. `updatedAt` also moves when a report is
 * read, so it only counts once a later report has coalesced into this one;
 * otherwise the report says what it said when it was created.
 */
function reportedAt(record: { createdAt: Date; updatedAt: Date; coalescedCount?: number }): Date {
  return (record.coalescedCount ?? 1) > 1 ? record.updatedAt : record.createdAt;
}

/**
 * Whether the newest report `senderSessionId` put on the recipient thread is
 * already this exact `failed` backstop. A session stuck failing the same way
 * (a run that dies before the model, restarted over and over) then reports
 * once, not once per attempt; any other report in between resets it, and
 * so does a person starting the card's stage again (`kickoffId`).
 */
export async function repeatsLastFailure(
  notifications: FactoryReporting['notifications'],
  {
    senderSessionId,
    recipientThreadId,
    summary,
    kickoffId,
  }: { senderSessionId: string; recipientThreadId: string; summary: string; kickoffId?: string },
): Promise<boolean> {
  const last = await lastReport(notifications, { senderSessionId, recipientThreadId });
  return (
    last?.kind === 'failed' &&
    last.attributes?.backstop === 'true' &&
    last.summary === summary &&
    // A person started the stage again: its failure is news to whoever asked, however it repeats.
    (kickoffId === undefined || last.attributes?.kickoff === kickoffId)
  );
}

/**
 * Whether the newest report `senderSessionId` put on the recipient thread
 * already says it is done. A session woken again after it finished (a PR it
 * subscribed to gets comments, reviews and CI results) ends each of those runs
 * with nothing new to say, so the follower hears "finished" once, not per wake.
 * A run a person started (`kickoffId`) is what they are waiting to hear about,
 * so only a "done" from that same start counts.
 */
async function alreadyReportedDone(
  notifications: FactoryReporting['notifications'],
  { kickoffId, ...target }: { senderSessionId: string; recipientThreadId: string; kickoffId?: string },
): Promise<boolean> {
  const last = await lastReport(notifications, target);
  const done = last?.kind === 'done' || (last?.kind === 'reply' && last.attributes?.status === 'done');
  return done && (kickoffId === undefined || last.attributes?.kickoff === kickoffId);
}

export function reportNotification({
  sender,
  status,
  message,
  attributes = {},
}: {
  sender: FactoryReportSender;
  status?: FactoryReportStatus;
  message: string;
  attributes?: Record<string, string>;
}): Omit<SendNotificationSignalInput, 'source'> {
  const form = FACTORY_REPORT_FORMS[status ?? 'report'];
  return {
    kind: form.kind,
    priority: form.priority,
    // The whole text: a notification's summary is all the recipient's agent ever sees, even
    // through notification_inbox (which hides payloads), so a cut-off report loses its verdict.
    summary: message,
    payload: { message },
    sourceId: sender.sessionId,
    ...(form.coalesce ? { coalesceKey: `factory-session:${sender.sessionId}:${form.kind}` } : {}),
    attributes: {
      ...attributes,
      ...(status ? { status } : {}),
      // Last, so nothing above can claim another sender.
      'from-session': sender.sessionId,
      'from-thread': sender.threadId,
      'from-user': sender.userId,
    },
  };
}

/** Everyone following a work item, except the session doing the reporting. */
export async function workItemReportRecipients(
  workItems: Pick<WorkItemsStorage, 'listWorkItemSubscribers'>,
  { orgId, workItemId, senderSessionId }: { orgId: string; workItemId: string; senderSessionId: string },
): Promise<FactoryDeliveryTarget[]> {
  const subscribers = await workItems.listWorkItemSubscribers({ orgId, workItemId });
  return subscribers
    .filter(subscriber => subscriber.sessionId !== senderSessionId)
    .map(subscriber => ({ sessionId: subscriber.sessionId, threadId: subscriber.threadId }));
}

/** How reports name an item: `#n`, else its quoted title, else its id. */
async function workItemReference(
  workItems: Pick<WorkItemsStorage, 'getForProject'>,
  { orgId, factoryProjectId, workItemId }: { orgId: string; factoryProjectId: string; workItemId: string },
): Promise<{ label: string; ref: string }> {
  const item = await workItems.getForProject(orgId, factoryProjectId, workItemId);
  const number = item ? workItemNumber(item) : null;
  if (number !== null) return { label: `#${number}`, ref: `#${number}` };
  return { label: item ? `"${item.title}"` : workItemId, ref: workItemId };
}

/** Attributes that say which item and role a worker's report is about. */
export async function workItemReportAttributes(
  workItems: Pick<WorkItemsStorage, 'getForProject'>,
  {
    orgId,
    factoryProjectId,
    workItemId,
    role,
  }: { orgId: string; factoryProjectId: string; workItemId: string; role: string },
): Promise<{ label: string; attributes: Record<string, string> }> {
  const { label, ref } = await workItemReference(workItems, { orgId, factoryProjectId, workItemId });
  return { label, attributes: { 'work-item': ref, role } };
}

export type FactoryRunOutcome =
  | { status: 'done' }
  | { status: 'failed'; reason: string; failureCode?: string }
  | {
      status: 'blocked';
      toolName?: string;
      toolCallId?: string;
      /** The call waits for a person to allow it. */
      approval?: boolean;
      /** The tool paused itself, and a yes or no from a follower is all it needs. */
      decision?: boolean;
    };

/** `waiting`: the session is waiting for an answer, so a later run owes the final report. */
export interface FactoryRunEndResult {
  waiting: boolean;
  deliveries?: FactoryDeliveryResult[];
}

/**
 * The run-end backstop: send `outcome` to each recipient that hasn't heard how
 * run `runId` ended. An agent's own `done` or `failed` report in that run wins.
 * A run that completes after the agent's own `blocked` sends nothing: the agent
 * ended its turn to wait for an answer, and its `done` comes from a later run.
 * The same run reported twice (two processes watching it, or a recovered run)
 * sends once. A run a person started (`kickoff`) is always news to its
 * followers the first time it ends; a run something else woke is news only
 * when it says something new.
 */
export async function sendRunEndReport(
  reporting: FactoryReporting,
  {
    sender,
    recipients,
    runId,
    outcome,
    subject,
    attributes = {},
    kickoff,
  }: {
    sender: FactoryReportSender;
    recipients: FactoryDeliveryTarget[];
    /** The run that ended. Without it, nothing can tell whether the run was reported, so it is. */
    runId?: string;
    outcome: FactoryRunOutcome;
    /** Who finished, e.g. "The work session for #12". */
    subject: string;
    attributes?: Record<string, string>;
    /** The decision a person released to start this run, when one did. */
    kickoff?: string;
  },
): Promise<FactoryRunEndResult> {
  const message =
    outcome.status === 'done'
      ? `${subject} finished.`
      : outcome.status === 'failed'
        ? `${subject} failed${outcome.failureCode ? ` (${outcome.failureCode})` : ''}: ${outcome.reason}`
        : outcome.approval
          ? `${subject} is waiting for someone to approve ${outcome.toolName ?? 'a tool call'} in that session.`
          : `${subject} is waiting${outcome.toolName ? ` on ${outcome.toolName}` : ''} and needs an answer.${
              outcome.decision && outcome.toolCallId
                ? ` Approve or decline it with factory_answer_approval (sessionId "${sender.sessionId}", toolCallId "${outcome.toolCallId}").`
                : ''
            }`;
  const toolCallId = outcome.status === 'blocked' ? outcome.toolCallId : undefined;
  const notification = reportNotification({
    sender,
    status: outcome.status,
    message,
    attributes: {
      ...attributes,
      backstop: 'true',
      ...(runId ? { run: runId } : {}),
      ...(outcome.status === 'failed' && outcome.failureCode ? { 'failure-code': outcome.failureCode } : {}),
      ...(outcome.status !== 'blocked' && kickoff ? { kickoff } : {}),
      ...(outcome.status === 'blocked' && outcome.toolName ? { 'parked-tool': outcome.toolName } : {}),
      ...(toolCallId ? { 'tool-call-id': toolCallId } : {}),
      ...(outcome.status === 'blocked' && (outcome.approval || outcome.decision) ? { 'waiting-for': 'approval' } : {}),
    },
  });
  // Collapses a second notice for the same run end while the first is still unread.
  if (runId) {
    notification.dedupeKey = `factory-run-end:${sender.sessionId}:${runId}:${outcome.status}${toolCallId ? `:${toolCallId}` : ''}`;
  }
  let waiting = outcome.status === 'blocked';
  const deliveries: FactoryDeliveryResult[] = [];
  for (const recipient of recipients) {
    const ofRun = runId
      ? await reportsOfRun(reporting.notifications, {
          senderSessionId: sender.sessionId,
          recipientThreadId: recipient.threadId,
          runId,
        })
      : [];
    const agentSaid = (statuses: string[]) =>
      ofRun.some(record => record.attributes?.backstop !== 'true' && statuses.includes(reportStatus(record) ?? ''));
    // The agent already told this follower how the run went.
    if (agentSaid(outcome.status === 'blocked' ? ['blocked'] : ['done', 'failed'])) continue;
    // Only the agent's own `blocked` means it ended its turn to wait; a backstop `blocked` from a parked run doesn't.
    if (outcome.status === 'done' && agentSaid(['blocked'])) {
      waiting = true;
      continue;
    }
    // This run end was already reported, by another process watching the run or before a recovery.
    // A run parked on two tool calls in turn is waiting on each, so each is its own end.
    if (
      ofRun.some(
        record =>
          record.attributes?.backstop === 'true' &&
          record.kind === notification.kind &&
          record.attributes?.['tool-call-id'] === toolCallId,
      )
    ) {
      continue;
    }
    if (
      outcome.status === 'done' &&
      (await alreadyReportedDone(reporting.notifications, {
        senderSessionId: sender.sessionId,
        recipientThreadId: recipient.threadId,
        ...(kickoff ? { kickoffId: kickoff } : {}),
      }))
    ) {
      continue;
    }
    if (
      outcome.status === 'failed' &&
      (await repeatsLastFailure(reporting.notifications, {
        senderSessionId: sender.sessionId,
        recipientThreadId: recipient.threadId,
        summary: message,
        ...(kickoff ? { kickoffId: kickoff } : {}),
      }))
    ) {
      continue;
    }
    deliveries.push(await reporting.deliver(recipient, notification));
  }
  return { waiting, deliveries };
}

export interface FactoryRunEndInput {
  orgId: string;
  factoryProjectId: string;
  workItemId: string;
  role: string;
  sender: FactoryReportSender;
  runId?: string;
  /** The ids of the signals that reached the run; a person's kickoff among them makes its end news. */
  signalIds?: string[];
  outcome: FactoryRunOutcome;
}

export type FactoryRunEndReporter = (input: FactoryRunEndInput) => Promise<FactoryRunEndResult>;

/** A kickoff's signal id is its decision's id, with `:retry:<n>` or `:resume:<n>` for a later delivery of it. */
const KICKOFF_SIGNAL_ID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?::(?:retry|resume):.*)?$/i;

/**
 * The decision a person released to start `role` on the card, when one of the run's signals
 * delivered it. Retries keep the decision; starting the stage again makes a new one.
 * Automatic starts (a rule re-entering the stage on a push) are not counted, so a card failing
 * the same way on every push reports once.
 */
async function personKickoff(
  workItems: Pick<WorkItemsStorage, 'getDeferredDecision'>,
  {
    orgId,
    factoryProjectId,
    workItemId,
    role,
    signalIds = [],
  }: { orgId: string; factoryProjectId: string; workItemId: string; role: string; signalIds?: string[] },
): Promise<string | undefined> {
  const decisionIds = new Set(signalIds.flatMap(id => KICKOFF_SIGNAL_ID.exec(id)?.[1] ?? []));
  for (const decisionId of decisionIds) {
    const decision = await workItems.getDeferredDecision(orgId, factoryProjectId, decisionId);
    if (
      decision?.workItemId === workItemId &&
      decision.decision.type === 'invokeSkill' &&
      decision.decision.role === role &&
      decision.approvedAt &&
      isHumanActorId(decision.approvedBy ?? undefined)
    ) {
      return decision.id;
    }
  }
  return undefined;
}

/** The backstop for a work-item run: reports to the item's subscribers. Failures are logged, never thrown. */
export function createWorkItemRunEndReporter({
  workItems,
  reporting,
  onRunEnd,
}: {
  workItems: Pick<WorkItemsStorage, 'listWorkItemSubscribers' | 'getForProject' | 'getDeferredDecision'>;
  /** Resolved per report: the controller exists only once the mount is up. */
  reporting: () => Promise<FactoryReporting | null>;
  /** Told of every run end first, e.g. integrations' `afterWorkItemRun`; must not throw. */
  onRunEnd?: (input: FactoryRunEndInput) => Promise<void>;
}): FactoryRunEndReporter {
  return async input => {
    await onRunEnd?.(input);
    try {
      const resolved = await reporting();
      if (!resolved) return { waiting: false };
      const recipients = await workItemReportRecipients(workItems, {
        orgId: input.orgId,
        workItemId: input.workItemId,
        senderSessionId: input.sender.sessionId,
      });
      if (recipients.length === 0) return { waiting: false };
      const { label, attributes } = await workItemReportAttributes(workItems, input);
      const kickoff =
        input.outcome.status === 'blocked'
          ? undefined
          : // Without it the report still goes out, judged as if no one had started the stage again.
            await personKickoff(workItems, input).catch(error => {
              console.warn('[Factory reports] Unable to read what started this run; reporting without it.', error);
              return undefined;
            });
      return await sendRunEndReport(resolved, {
        sender: input.sender,
        recipients,
        ...(input.runId ? { runId: input.runId } : {}),
        outcome: input.outcome,
        subject: `The ${input.role} session for ${label}`,
        attributes,
        ...(kickoff ? { kickoff } : {}),
      });
    } catch (error) {
      console.warn('[Factory reports] Unable to send the run-end report.', error);
      return { waiting: false };
    }
  };
}

export interface FactoryStageChange {
  orgId: string;
  factoryProjectId: string;
  workItemId: string;
  fromStage: string | undefined;
  toStage: string;
  /** The boards the move left and entered. Named in the notice when they differ. */
  fromBoard?: string;
  toBoard?: string;
}

/**
 * Tells a work item's subscribers it moved, at `low` priority. Only sessions
 * already live hear it: a stage change never brings a session online; an
 * offline subscriber sees the stage in its state signal on its next turn.
 */
export function createStageChangeNotifier({
  workItems,
  reporting,
}: {
  workItems: Pick<WorkItemsStorage, 'listWorkItemSubscribers' | 'getForProject'>;
  reporting: () => Promise<FactoryReporting | null>;
}): (change: FactoryStageChange) => Promise<void> {
  return async change => {
    const subscribers = await workItems.listWorkItemSubscribers({
      orgId: change.orgId,
      workItemId: change.workItemId,
    });
    if (subscribers.length === 0) return;
    const resolved = await reporting();
    if (!resolved) return;
    const { label, ref } = await workItemReference(workItems, change);
    // On another board a phase of the same name is a different phase: a board change names both
    // boards so the notice never reads as staying put.
    const movedBoards =
      change.fromBoard !== undefined && change.toBoard !== undefined && change.fromBoard !== change.toBoard;
    const summary = movedBoards
      ? change.fromStage
        ? `${label} moved from ${change.fromStage} on the ${change.fromBoard} board to ${change.toStage} on the ${change.toBoard} board.`
        : `${label} moved to ${change.toStage} on the ${change.toBoard} board.`
      : change.fromStage
        ? `${label} moved from ${change.fromStage} to ${change.toStage}.`
        : `${label} moved to ${change.toStage}.`;
    const notification: Omit<SendNotificationSignalInput, 'source'> = {
      kind: 'stage',
      priority: 'low',
      summary,
      payload: { message: summary },
      sourceId: change.workItemId,
      coalesceKey: `factory-stage:${change.workItemId}`,
      attributes: {
        'work-item': ref,
        ...(change.fromStage ? { 'from-stage': change.fromStage } : {}),
        'to-stage': change.toStage,
        ...(movedBoards ? { 'from-board': change.fromBoard!, 'to-board': change.toBoard! } : {}),
      },
    };
    for (const subscriber of subscribers) {
      try {
        await resolved.deliver({ sessionId: subscriber.sessionId, threadId: subscriber.threadId }, notification, {
          onlyIfLive: true,
        });
      } catch (error) {
        console.warn(`[Factory reports] Unable to tell ${subscriber.sessionId} that ${label} moved.`, error);
      }
    }
  };
}

/**
 * Tells a session whose command was refused for an environment build how the
 * build ended, on the thread the session is on when the build ends. A session
 * that isn't live isn't told; its next command gets the build's answer anyway.
 */
export function createEnvironmentBuildNotifier({
  reporting,
  currentThreadId,
  logger = console,
}: {
  reporting: () => Promise<FactoryReporting | null>;
  currentThreadId: (sessionId: string) => Promise<string | undefined>;
  logger?: Pick<Console, 'info'>;
}): (waiter: { sessionId: string }, message: string) => Promise<void> {
  return async (waiter, message) => {
    const resolved = await reporting();
    const threadId = await currentThreadId(waiter.sessionId);
    if (!resolved || !threadId) {
      logger.info('[Mastra Factory] environment build waiter not told', {
        sessionId: waiter.sessionId,
        reason: resolved ? 'no-thread' : 'no-reporting',
      });
      return;
    }
    const result = await resolved.deliver(
      { sessionId: waiter.sessionId, threadId },
      {
        kind: 'environment-build',
        priority: 'medium',
        summary: message,
        payload: { message },
        sourceId: waiter.sessionId,
      },
    );
    if (result.delivered === 'skipped') {
      logger.info('[Mastra Factory] environment build waiter not told', {
        sessionId: waiter.sessionId,
        threadId,
        reason: result.reason,
      });
    }
  };
}

/** Reports one run end of a session; the thread is the one the run used. */
export type FactorySessionRunEndReporter = (input: {
  sessionId: string;
  threadId: string | null;
  outcome: FactoryRunOutcome;
  run: EndedRun;
}) => Promise<void>;

/** A tool call a session's run is holding until someone approves or declines it. */
export interface FactoryApprovalRequest {
  sessionId: string;
  threadId: string | null;
  toolName: string;
  toolCallId: string;
  args: unknown;
}

export type FactoryApprovalNotifier = (request: FactoryApprovalRequest) => Promise<void>;

interface SessionReportDependencies {
  sessions: Pick<SourceControlSessionLookup, 'getBySessionId'>;
  workItems: Pick<
    WorkItemsStorage,
    | 'findActiveRunBindingForSession'
    | 'findRunBindingBySession'
    | 'listWorkItemSubscribers'
    | 'getForProject'
    | 'getDeferredDecision'
  >;
  reporting: () => Promise<FactoryReporting | null>;
  onRunEnd?: (input: FactoryRunEndInput) => Promise<void>;
}

/** How much of a gated call's arguments an approval notice quotes. */
const APPROVAL_ARGS_LENGTH = 3000;

/**
 * Who hears from a session: a work session (one with an active run binding)
 * reports to its item's followers, a side session to the session that started
 * it. Any other session (a person's own) has nobody to tell.
 */
async function sessionAudience(
  { sessions, workItems }: Omit<SessionReportDependencies, 'reporting'>,
  sessionId: string,
  threadId: string | null,
  /** When the run started: a binding revoked since then (the run moved its card to a finished stage) still counts. */
  since?: Date,
): Promise<
  | {
      kind: 'work-item';
      binding: NonNullable<Awaited<ReturnType<WorkItemsStorage['findActiveRunBindingForSession']>>>;
      sender: FactoryReportSender;
    }
  | {
      kind: 'origin';
      sender: FactoryReportSender;
      recipient: FactoryDeliveryTarget;
      subject: string;
      /** Set while the origin has muted this side session's reports (approval notices still go through). */
      mutedAt: Date | null;
    }
  | null
> {
  const row = await sessions.getBySessionId(sessionId);
  if (!row?.factoryProjectId) return null;
  let binding = await workItems.findActiveRunBindingForSession({
    orgId: row.orgId,
    factoryProjectId: row.factoryProjectId,
    sessionId: row.sessionId,
  });
  if (!binding && since && threadId) {
    // The binding records the memory resource the run used: the Factory's, its
    // own id for a run kept on its own resource, or its owner's for a person's
    // session the run started in.
    for (const resourceId of new Set([row.factoryProjectId, row.sessionId, row.userId])) {
      const latest = await workItems.findRunBindingBySession({
        factoryProjectId: row.factoryProjectId,
        threadId,
        resourceId,
        sessionId: row.sessionId,
      });
      if (latest?.orgId === row.orgId && latest.revokedAt && latest.revokedAt >= since) {
        binding = latest;
        break;
      }
    }
  }
  if (binding) {
    return {
      kind: 'work-item',
      binding,
      sender: { sessionId: row.sessionId, threadId: binding.threadId, userId: row.userId },
    };
  }
  if (!row.originSessionId || !row.originThreadId || !threadId) return null;
  return {
    kind: 'origin',
    sender: { sessionId: row.sessionId, threadId, userId: row.userId },
    recipient: { sessionId: row.originSessionId, threadId: row.originThreadId },
    subject: `The side session "${row.title ?? row.sessionId}"`,
    mutedAt: row.originMutedAt ?? null,
  };
}

/** Reports each run end of a work or side session to whoever follows it. */
export function createSessionRunEndReporter(deps: SessionReportDependencies): FactorySessionRunEndReporter {
  const workItemRunEnd = createWorkItemRunEndReporter(deps);
  return async ({ sessionId, threadId, outcome, run }) => {
    const audience = await sessionAudience(deps, sessionId, threadId, run.startedAt);
    if (!audience) return;
    if (audience.kind === 'work-item') {
      const { binding, sender } = audience;
      await workItemRunEnd({
        orgId: binding.orgId,
        factoryProjectId: binding.factoryProjectId,
        workItemId: binding.workItemId,
        role: binding.role,
        sender,
        ...(run.id ? { runId: run.id } : {}),
        ...(run.signalIds ? { signalIds: run.signalIds } : {}),
        outcome,
      });
      return;
    }
    // A muted origin still hears when the session is blocked: nothing else would tell it the session is waiting.
    if (audience.mutedAt && outcome.status !== 'blocked') return;
    const resolved = await deps.reporting();
    if (!resolved) return;
    await sendRunEndReport(resolved, {
      sender: audience.sender,
      recipients: [audience.recipient],
      ...(run.id ? { runId: run.id } : {}),
      outcome,
      subject: audience.subject,
    });
  };
}

/**
 * Tells whoever follows a session, urgently, the moment its run holds a tool
 * call for approval. The run stays open on the gate, so no run end would say
 * so; the notice names the session and call so a follower can answer it with
 * `factory_answer_approval`.
 */
export function createSessionApprovalNotifier(deps: SessionReportDependencies): FactoryApprovalNotifier {
  return async ({ sessionId, threadId, toolName, toolCallId, args }) => {
    const audience = await sessionAudience(deps, sessionId, threadId);
    if (!audience) return;
    const resolved = await deps.reporting();
    if (!resolved) return;
    let subject: string;
    let recipients: FactoryDeliveryTarget[];
    let attributes: Record<string, string> = {};
    if (audience.kind === 'work-item') {
      const { binding } = audience;
      recipients = await workItemReportRecipients(deps.workItems, {
        orgId: binding.orgId,
        workItemId: binding.workItemId,
        senderSessionId: audience.sender.sessionId,
      });
      const named = await workItemReportAttributes(deps.workItems, binding);
      subject = `The ${binding.role} session for ${named.label}`;
      attributes = named.attributes;
    } else {
      recipients = [audience.recipient];
      subject = audience.subject;
    }
    if (recipients.length === 0) return;
    const argsText = JSON.stringify(args ?? {}) ?? '{}';
    const quoted = argsText.length > APPROVAL_ARGS_LENGTH ? `${argsText.slice(0, APPROVAL_ARGS_LENGTH)}…` : argsText;
    const message = [
      `${subject} is waiting for approval to run ${toolName} with ${quoted}.`,
      `Answer it with factory_answer_approval (sessionId "${audience.sender.sessionId}", toolCallId "${toolCallId}"), or open that session to approve or decline it there.`,
    ].join(' ');
    const notification = {
      ...reportNotification({
        sender: audience.sender,
        message,
        attributes: { ...attributes, 'waiting-for': 'approval', 'tool-name': toolName, 'tool-call-id': toolCallId },
      }),
      kind: 'approval',
      priority: 'urgent' as const,
      // One notice per held call, even if the gate is announced again.
      dedupeKey: `factory-approval:${toolCallId}`,
    };
    for (const recipient of recipients) await resolved.deliver(recipient, notification);
  };
}
