import type { ChannelHandlerContext } from '@mastra/core/channels';
import type { RequestContext } from '@mastra/core/request-context';

import type { Card, WorkItemsStorage } from '../../../storage/domains/work-items/base.js';
import { ALERT_THREAD_CONTEXT_KEY, ALERT_THREAD_SETTING } from '../../alerts/mention.js';
import type { AlertThreadCard, AlertThreads } from '../../alerts/mention.js';
import { ALERT_INTEGRATION_ID } from '../../alerts/rules.js';
import { alertThreadOwnsPullRequestAnnouncements } from '../../alerts/slack-status.js';
import type { GatedMessage, StoredThread } from '../platform.js';
import { typedText } from './raw-message.js';

/**
 * The alert card whose Slack thread this is. A failed lookup is logged and treated as no alert, so
 * ordinary routing goes on. Either way the run is marked as possibly reading alert content, which
 * keeps the general Slack tools from it (see `SlackIntegration.agentTools`).
 */
export async function findAlertThreadCard(
  alertThreads: AlertThreads,
  thread: { teamId: string | undefined; threadId: string; requestContext?: RequestContext },
): Promise<AlertThreadCard | null> {
  if (!thread.teamId) return null;
  try {
    const card = await alertThreads.find({ teamId: thread.teamId, threadId: thread.threadId });
    if (card) thread.requestContext?.set(ALERT_THREAD_CONTEXT_KEY, true);
    return card;
  } catch (error) {
    console.warn('[slack] Could not look up whether this thread is an alert; routing it as an ordinary thread:', error);
    // Confines this turn only: a lookup failure doesn't make the thread an alert's for good.
    thread.requestContext?.set(ALERT_THREAD_CONTEXT_KEY, 'unknown');
    return null;
  }
}

/**
 * Marks a memory thread as an alert's, the setting {@link AlertConfinement} reads on later turns. A
 * failed write throws, to refuse the message rather than leave the session unmarked.
 */
export async function markAlertThread(stored: StoredThread, ctx: ChannelHandlerContext): Promise<void> {
  if (stored.metadata?.[ALERT_THREAD_SETTING] === 'true') return;
  const store = await ctx.mastra?.getStorage()?.getStore('memory');
  if (!store) throw new Error('Could not mark this alert thread: memory storage is unavailable.');
  await store.patchThread({ id: stored.id, metadata: { ...stored.metadata, [ALERT_THREAD_SETTING]: 'true' } });
}

/**
 * A same-org mention in an alert's thread is noted on its card, and a new session starts with the
 * card's context. A failed timeline write is logged; the mention still dispatches with the brief.
 */
export async function noteAlertMention(
  alertThreads: AlertThreads,
  card: AlertThreadCard,
  { thread, message, link }: Pick<GatedMessage, 'thread' | 'message' | 'link'>,
): Promise<void> {
  if (link?.orgId !== card.orgId) return;
  await alertThreads
    .recordMention(card, {
      author: message.author.fullName || message.author.userName || message.author.userId,
      text: typedText(message),
      at: new Date(),
    })
    .catch(error => console.warn(`[slack] Could not note the mention on alert card ${card.id}:`, error));
  if (!(await thread.isSubscribed())) message.text = `${card.preamble}\n\n${message.text}`;
}

type RunBindingLookups = Pick<WorkItemsStorage, 'findActiveRunBindingByThread' | 'listRunBindingsForSession' | 'get'>;

/**
 * Tells which runs read untrusted alert content, so they get no Slack tools beyond the reply into
 * their own thread. `workItems` is read on each call: it is only known once channels are set up.
 */
export class AlertConfinement {
  readonly #workItems: () => RunBindingLookups | undefined;

  constructor(workItems: () => RunBindingLookups | undefined) {
    this.#workItems = workItems;
  }

  /** Whether the run works on an alert, now or on an earlier turn. A failed check confines it too. */
  async confines(requestContext: RequestContext): Promise<boolean> {
    try {
      return (await this.#inAlertThread(requestContext)) || (await this.#everServedAlert(requestContext));
    } catch (error) {
      console.warn('[slack] Could not check whether this run works on an alert; leaving out Slack tools:', error);
      return true;
    }
  }

  /** A Mastra Alerts card's own Slack status carries its PR link; see `alertThreadOwnsPullRequestAnnouncements`. */
  async ownsAnnouncement(requestContext: RequestContext, pullRequestUrl: string): Promise<boolean> {
    try {
      return alertThreadOwnsPullRequestAnnouncements(await this.#runCard(requestContext), pullRequestUrl);
    } catch (error) {
      // A duplicate announcement beats a missing one.
      console.warn('[slack] Could not check whether an alert owns this thread:', error);
      return false;
    }
  }

  /** The card the session's active run works on, or null when none is bound. Throws when a bound card is missing. */
  async #runCard(requestContext: RequestContext): Promise<Card | null> {
    const workItems = this.#workItems();
    const controller = requestContext.get('controller') as
      { threadId?: string; resourceId?: string; sessionId?: string } | undefined;
    const user = requestContext.get('user') as { organizationId?: string } | undefined;
    if (!workItems || !controller?.threadId || !controller.resourceId || !controller.sessionId) return null;
    if (!user?.organizationId) return null;
    const binding = await workItems.findActiveRunBindingByThread({
      orgId: user.organizationId,
      threadId: controller.threadId,
      resourceId: controller.resourceId,
      sessionId: controller.sessionId,
    });
    if (!binding) return null;
    const card = await workItems.get({ orgId: binding.orgId, id: binding.workItemId });
    if (!card) throw new Error(`Run is bound to card ${binding.workItemId}, which could not be found.`);
    return card;
  }

  /**
   * Whether this run's memory thread is an alert's Slack thread: the Slack handler marked this
   * message as one, or an earlier one did and it was kept on the thread. Marking keeps it there.
   */
  async #inAlertThread(requestContext: RequestContext): Promise<boolean> {
    const controller = requestContext.get('controller') as
      | {
          getThreadSetting?: (key: string) => Promise<unknown>;
          setThreadSetting?: (setting: { key: string; value: unknown }) => Promise<void>;
        }
      | undefined;
    const marked = requestContext.get(ALERT_THREAD_CONTEXT_KEY);
    if (marked === 'unknown') return true;
    if (marked === true) {
      // This turn is confined either way. A failed write is retried by the next Slack message,
      // which marks the thread before it dispatches (see `markAlertThread`).
      await controller?.setThreadSetting?.({ key: ALERT_THREAD_SETTING, value: 'true' }).catch((error: unknown) => {
        console.error('[slack] Could not keep this alert thread confined on later turns:', error);
      });
      return true;
    }
    return (await controller?.getThreadSetting?.(ALERT_THREAD_SETTING)) === 'true';
  }

  /**
   * Whether this session ever ran for a Mastra Alerts card, revoked bindings included, so a session
   * resumed after its alert run ended (a thread reply after terminal cleanup) stays confined.
   * Throws when a card the session was bound to is missing.
   */
  async #everServedAlert(requestContext: RequestContext): Promise<boolean> {
    const workItems = this.#workItems();
    const controller = requestContext.get('controller') as { sessionId?: string } | undefined;
    const user = requestContext.get('user') as { organizationId?: string } | undefined;
    if (!workItems || !controller?.sessionId || !user?.organizationId) return false;
    const bindings = await workItems.listRunBindingsForSession({
      orgId: user.organizationId,
      sessionId: controller.sessionId,
    });
    for (const workItemId of new Set(bindings.map(binding => binding.workItemId))) {
      const card = await workItems.get({ orgId: user.organizationId, id: workItemId });
      if (!card) throw new Error(`Session was bound to card ${workItemId}, which could not be found.`);
      if (card.externalSource?.integrationId === ALERT_INTEGRATION_ID) return true;
    }
    return false;
  }
}
