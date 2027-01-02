/**
 * Reports from sessions doing the work back to whoever follows it: a side
 * session's origin, or every subscriber of a work item. The agent reports with
 * `factory_message_origin`; when a run ends without one, the run-end backstop
 * sends it.
 */

import type {
  NotificationPriority,
  NotificationRecord,
  NotificationsStorage,
  SendNotificationSignalInput,
} from '@mastra/core/notifications';

import type { SourceControlSessionLookup } from '../session/factory-session.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { workItemNumber } from '../work-items/card-number.js';
import { FACTORY_SESSION_NOTIFICATION_SOURCE } from './deliver.js';
import type { FactoryDeliveryResult, FactoryDeliveryTarget } from './deliver.js';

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

/**
 * How long a follower can go without being woken by a session that keeps
 * reporting progress. Progress is `low` so it doesn't wake an idle follower on
 * every plan step, but a follower talking to a person (a Slack thread) then
 * says nothing for as long as the work takes, and people nudge it to ask why.
 */
export const PROGRESS_WAKE_INTERVAL_MS = 15 * 60 * 1000;

/** Priorities that wake an idle follower. */
export const WAKING_PRIORITIES: NotificationPriority[] = ['urgent', 'high', 'medium'];

/**
 * Whether a progress report should wake the follower on `recipientThreadId`:
 * no session has put a report there that could wake it (anything not `low`)
 * for {@link PROGRESS_WAKE_INTERVAL_MS}, and the sender started at least that
 * long ago. Counting every sender keeps a follower running many sessions to
 * one progress wake per interval. When the sender's start isn't known, it
 * doesn't wake.
 */
export async function progressWakesFollower(
  notifications: FactoryReporting['notifications'],
  {
    recipientThreadId,
    senderStartedAt,
    now = Date.now(),
  }: { recipientThreadId: string; senderStartedAt?: Date; now?: number },
): Promise<boolean> {
  if (!senderStartedAt || now - senderStartedAt.getTime() < PROGRESS_WAKE_INTERVAL_MS) return false;
  return !(await reachedSince(notifications, {
    threadId: recipientThreadId,
    // A wake exactly one interval ago no longer holds the next one back.
    since: new Date(now - PROGRESS_WAKE_INTERVAL_MS + 1),
  }));
}

/**
 * When a notification reached its thread: delivered in full, taken mid-run in
 * a summary, or read from the inbox. One still waiting in the queue, such as a
 * report held past the signal cap, hasn't, whatever its scheduled time.
 */
export function reachedAt(
  record: Pick<
    NotificationRecord,
    'deliveredAt' | 'summarySignalId' | 'lastDeliveryAttemptAt' | 'updatedAt' | 'seenAt'
  >,
): Date | undefined {
  if (record.deliveredAt) return record.deliveredAt;
  if (record.summarySignalId) return record.lastDeliveryAttemptAt ?? record.updatedAt;
  return record.seenAt;
}

/**
 * Whether a Factory session notification that could wake `threadId` (not
 * `low`) and matches `match` reached it at or after `since`. Reads the most
 * recently updated first and stops at the first record last updated before
 * `since`: a record is updated when it reaches the thread, so nothing older
 * can match, and records still queued can't push a delivered one out of the
 * scan. It reads only what was updated since `since`, so it ends without a
 * page cap; a cap would let enough newer records hide a delivered one.
 */
export async function reachedSince(
  notifications: FactoryReporting['notifications'],
  {
    threadId,
    since,
    match = () => true,
  }: { threadId: string; since: Date; match?: (record: NotificationRecord) => boolean },
): Promise<boolean> {
  let cursor: { order: 'newest'; updatedAt: Date; id: string } | undefined;
  for (;;) {
    const records = await notifications.listNotifications({
      order: 'newest',
      threadId,
      source: FACTORY_SESSION_NOTIFICATION_SOURCE,
      priority: WAKING_PRIORITIES,
      limit: FINAL_REPORT_SCAN,
      ...(cursor ? { cursor } : {}),
    });
    for (const record of records) {
      if (record.updatedAt < since) return false;
      const at = reachedAt(record);
      if (at && at >= since && match(record)) return true;
    }
    const last = records.at(-1);
    if (!last || records.length < FINAL_REPORT_SCAN) return false;
    cursor = { order: 'newest', updatedAt: last.updatedAt, id: last.id };
  }
}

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

/**
 * Whether `senderSessionId` already put a report of one of `kinds` on the
 * recipient thread since `since`. Reads the durable notifications store, so it
 * holds across restarts. `listNotifications` has no time filter: records come
 * newest-updated first, and the scan stops at the first one last updated
 * before `since` (nothing after it can have been created later).
 */
export async function hasFinalReport(
  notifications: FactoryReporting['notifications'],
  {
    senderSessionId,
    recipientThreadId,
    since,
    kinds,
    agentOnly = false,
  }: {
    senderSessionId: string;
    recipientThreadId: string;
    since: Date;
    kinds: readonly string[];
    /** Ignore reports Factory sent on the session's behalf (the backstop). */
    agentOnly?: boolean;
  },
): Promise<boolean> {
  const records = await notifications.listNotifications({
    order: 'newest',
    threadId: recipientThreadId,
    source: FACTORY_SESSION_NOTIFICATION_SOURCE,
    limit: FINAL_REPORT_SCAN,
  });
  for (const record of records) {
    if (record.updatedAt < since) break;
    if (
      record.attributes?.['from-session'] === senderSessionId &&
      !(agentOnly && record.attributes?.backstop === 'true') &&
      // A reply carrying a final status counts like the report itself.
      (kinds.includes(record.kind) ||
        (record.kind === 'reply' &&
          typeof record.attributes?.status === 'string' &&
          kinds.includes(record.attributes.status))) &&
      record.createdAt >= since
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Whether this sender's approval notice for `toolCallId` already reached this
 * recipient during the run that just ended. That notice is the gate's own
 * report, so where it landed, the run-end backstop adds nothing but a second
 * copy. Read from the durable store like `hasFinalReport`, and matched just as
 * narrowly: the notice must be for this call, from this sender, on this
 * recipient's thread, created since the run began, and not a failed delivery —
 * a notice that never arrived leaves the backstop to wake the follower. An
 * earlier run's notice is older than this run's window, so a run that waits
 * again on the same call is still reported.
 */
async function sentApprovalNotice(
  notifications: FactoryReporting['notifications'],
  {
    senderSessionId,
    recipientThreadId,
    since,
    toolCallId,
  }: { senderSessionId: string; recipientThreadId: string; since: Date; toolCallId: string },
): Promise<boolean> {
  const records = await notifications.listNotifications({
    order: 'newest',
    threadId: recipientThreadId,
    source: FACTORY_SESSION_NOTIFICATION_SOURCE,
    limit: FINAL_REPORT_SCAN,
  });
  for (const record of records) {
    if (record.updatedAt < since) break;
    if (
      record.kind === 'approval' &&
      record.status !== 'failed' &&
      record.createdAt >= since &&
      record.attributes?.['from-session'] === senderSessionId &&
      record.attributes?.['tool-call-id'] === toolCallId
    ) {
      return true;
    }
  }
  return false;
}

/** Notification metadata key holding a run-end report's idempotency key. Metadata, so the follower's model never reads it. */
const RUN_END_KEY_METADATA = 'factoryRunEndKey';

/**
 * The newest report `senderSessionId` put on the recipient thread. With
 * `resending`, the `failed` row of that same keyed report is left out: the
 * follower may never have received it, and the new send revives it. Any other
 * `failed` row still counts, because a wake that failed after storing the
 * signal leaves the follower holding the report.
 */
async function lastReport(
  notifications: FactoryReporting['notifications'],
  {
    senderSessionId,
    recipientThreadId,
    resending,
  }: { senderSessionId: string; recipientThreadId: string; resending?: string },
) {
  const records = await notifications.listNotifications({
    order: 'newest',
    threadId: recipientThreadId,
    source: FACTORY_SESSION_NOTIFICATION_SOURCE,
    limit: FINAL_REPORT_SCAN,
  });
  return records
    .filter(
      record =>
        record.attributes?.['from-session'] === senderSessionId &&
        !(resending && record.status === 'failed' && record.metadata?.[RUN_END_KEY_METADATA] === resending),
    )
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
 * once, not once per attempt; any other report in between resets it.
 */
export async function repeatsLastFailure(
  notifications: FactoryReporting['notifications'],
  {
    senderSessionId,
    recipientThreadId,
    summary,
  }: { senderSessionId: string; recipientThreadId: string; summary: string },
): Promise<boolean> {
  const last = await lastReport(notifications, { senderSessionId, recipientThreadId });
  return last?.kind === 'failed' && last.attributes?.backstop === 'true' && last.summary === summary;
}

/**
 * Whether the newest report `senderSessionId` put on the recipient thread
 * already says it is done. A session woken again after it finished (a PR it
 * subscribed to gets comments, reviews and CI results) ends each of those runs
 * with nothing new to say, so the follower hears "finished" once, not per wake.
 * Skipped for a run that took a kickoff: a card runs all its stages in one
 * session, so that `done` belongs to an earlier stage. `resending` is the key
 * of the report about to be sent (see {@link lastReport}).
 */
async function alreadyReportedDone(
  notifications: FactoryReporting['notifications'],
  target: { senderSessionId: string; recipientThreadId: string; resending?: string },
): Promise<boolean> {
  const last = await lastReport(notifications, target);
  return last?.kind === 'done' || (last?.kind === 'reply' && last.attributes?.status === 'done');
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
  | {
      status: 'done';
      /** The run took a board kickoff, so its end is a stage's end and not a wake's. */
      boardStarted?: boolean;
    }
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
 * The run-end backstop: send `outcome` to each recipient that hasn't had a
 * final report from this sender since the run started. An agent's own `done`
 * or `failed` report wins. A run that completes after the agent's own
 * `blocked` sends nothing: the agent ended its turn to wait for an answer, and
 * its `done` comes from a later run. A `failed` backstop still goes out after an
 * earlier `blocked`.
 */
export async function sendRunEndReport(
  reporting: FactoryReporting,
  {
    sender,
    recipients,
    since,
    outcome,
    subject,
    attributes = {},
    runId,
  }: {
    sender: FactoryReportSender;
    recipients: FactoryDeliveryTarget[];
    since: Date;
    outcome: FactoryRunOutcome;
    /** Who finished, e.g. "The work session for #12". */
    subject: string;
    attributes?: Record<string, string>;
    /** The run that ended. Keys a finished run's report, so a follower gets it once however many processes hold the session. */
    runId?: string;
  },
): Promise<FactoryRunEndResult> {
  const kinds = outcome.status === 'blocked' ? ['blocked'] : ['done', 'failed'];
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
  const notification = reportNotification({
    sender,
    status: outcome.status,
    message,
    attributes: {
      ...attributes,
      backstop: 'true',
      ...(outcome.status === 'failed' && outcome.failureCode ? { 'failure-code': outcome.failureCode } : {}),
      ...(outcome.status === 'blocked' && outcome.toolName ? { 'parked-tool': outcome.toolName } : {}),
      ...(outcome.status === 'blocked' && outcome.toolCallId ? { 'tool-call-id': outcome.toolCallId } : {}),
      ...(outcome.status === 'blocked' && (outcome.approval || outcome.decision) ? { 'waiting-for': 'approval' } : {}),
    },
  });
  const idempotencyKey = runId ? runEndReportKey(sender.sessionId, runId, outcome) : undefined;
  const report = (recipient: FactoryDeliveryTarget, reportKinds: string[], agentOnly = false) =>
    hasFinalReport(reporting.notifications, {
      senderSessionId: sender.sessionId,
      recipientThreadId: recipient.threadId,
      since,
      kinds: reportKinds,
      agentOnly,
    });
  let waiting = outcome.status === 'blocked';
  const deliveries: FactoryDeliveryResult[] = [];
  for (const recipient of recipients) {
    // Only the agent's own reports count: an earlier run's backstop lands after this
    // run's window opened. A reply already told that follower how a finished run went.
    if (await report(recipient, outcome.status === 'done' ? [...kinds, 'reply'] : kinds, true)) continue;
    // Only the agent's own `blocked` means it ended its turn to wait; a backstop `blocked` from a parked run doesn't.
    if (outcome.status === 'done' && (await report(recipient, ['blocked'], true))) {
      waiting = true;
      continue;
    }
    if (
      outcome.status === 'done' &&
      !outcome.boardStarted &&
      (await alreadyReportedDone(reporting.notifications, {
        senderSessionId: sender.sessionId,
        recipientThreadId: recipient.threadId,
        resending: idempotencyKey,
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
      }))
    ) {
      continue;
    }
    // The approval notice that already woke this follower is the gate's own report, so the run
    // end would only tell them about the same held call a second time.
    if (
      outcome.status === 'blocked' &&
      outcome.approval &&
      outcome.toolCallId &&
      (await sentApprovalNotice(reporting.notifications, {
        senderSessionId: sender.sessionId,
        recipientThreadId: recipient.threadId,
        since,
        toolCallId: outcome.toolCallId,
      }))
    ) {
      continue;
    }
    deliveries.push(
      await reporting.deliver(
        recipient,
        idempotencyKey
          ? {
              ...notification,
              idempotencyKey,
              metadata: { ...notification.metadata, [RUN_END_KEY_METADATA]: idempotencyKey },
            }
          : notification,
      ),
    );
  }
  return { waiting, deliveries };
}

/**
 * The idempotency key of a run-end report, `factory:run-end:<session>:<run>:done`,
 * or nothing. Every process that holds the session builds the same key for a
 * finished run, whatever text it words the report with, so core stores that
 * report once per follower thread and only the first send wakes the follower.
 * A run finishes once per run id, so the key never holds back a later report.
 *
 * `blocked` and `failed` reports go out unkeyed, as before. Nothing every
 * process sees tells two pauses or two failures of one run id apart: a resumed
 * run keeps its id, a tool can pause itself or ask for approval again on the
 * same call, and a run can fail twice with the same text after another report.
 * A key built from what one process saw would then drop a report that has to
 * arrive.
 */
function runEndReportKey(senderSessionId: string, runId: string, outcome: FactoryRunOutcome): string | undefined {
  return outcome.status === 'done' ? `factory:run-end:${senderSessionId}:${runId}:done` : undefined;
}

export interface FactoryRunEndInput {
  orgId: string;
  factoryProjectId: string;
  workItemId: string;
  role: string;
  sender: FactoryReportSender;
  since: Date;
  outcome: FactoryRunOutcome;
  /** The run that ended. Unset for a board run that failed before it ran. */
  runId?: string;
}

export type FactoryRunEndReporter = (input: FactoryRunEndInput) => Promise<FactoryRunEndResult>;

/** The backstop for a work-item run: reports to the item's subscribers. Failures are logged, never thrown. */
export function createWorkItemRunEndReporter({
  workItems,
  reporting,
  onRunEnd,
}: {
  workItems: Pick<WorkItemsStorage, 'listWorkItemSubscribers' | 'getForProject'>;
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
      return await sendRunEndReport(resolved, {
        sender: input.sender,
        recipients,
        since: input.since,
        outcome: input.outcome,
        subject: `The ${input.role} session for ${label}`,
        attributes,
        ...(input.runId ? { runId: input.runId } : {}),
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
  since: Date;
  /** The run that ended, when the session knows it. */
  runId?: string;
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
    'findActiveRunBindingForSession' | 'findRunBindingBySession' | 'listWorkItemSubscribers' | 'getForProject'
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
  return async ({ sessionId, threadId, outcome, since, runId }) => {
    const audience = await sessionAudience(deps, sessionId, threadId, since);
    if (!audience) return;
    if (audience.kind === 'work-item') {
      const { binding, sender } = audience;
      await workItemRunEnd({
        orgId: binding.orgId,
        factoryProjectId: binding.factoryProjectId,
        workItemId: binding.workItemId,
        role: binding.role,
        sender,
        since,
        outcome,
        ...(runId ? { runId } : {}),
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
      since,
      outcome,
      subject: audience.subject,
      ...(runId ? { runId } : {}),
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
