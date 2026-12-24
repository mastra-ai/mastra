import type { ParsedGithubWebhook } from '../../github/webhook.js';
import {
  deliverGithubEvent,
  githubEventInstallationId,
  githubEventRepositoryId,
  parseGithubEvent,
} from './events.js';
import type { GithubEventDeliveryConfig, GithubEventLogger } from './events.js';
import type { LinkedGithubRepositories } from './linked-repositories.js';
import type { PlatformGithubModes } from './mode.js';

/** Deliveries remembered per process, so a replayed event is not handled twice. */
const RECENT_DELIVERIES_LIMIT = 1_000;

/** One legacy GitHub App webhook, as read from a repository's platform event log. */
export interface LegacyGithubEvent {
  /** The event log's id for it. */
  id: string;
  /** The GitHub event name (`X-GitHub-Event`). */
  event: string;
  deliveryId: string;
  payload: unknown;
}

export interface LegacyGithubEventsConfig {
  delivery: GithubEventDeliveryConfig;
  repositories: LinkedGithubRepositories;
  modes: PlatformGithubModes;
}

/**
 * Handles the legacy GitHub App's webhooks. Events for repositories no Factory
 * project links are dropped, as are events for orgs that switched to the
 * Connect GitHub App: their `github` connection delivers them. A failed
 * delivery throws, so the caller can retry it.
 */
export function legacyGithubEventHandler(
  config: LegacyGithubEventsConfig,
): (event: LegacyGithubEvent, logger?: GithubEventLogger) => Promise<void> {
  // Delivery is at-least-once: an event whose cursor wasn't saved comes back.
  // Handled deliveries are remembered so the replay is skipped.
  const handled = new Set<string>();
  return async (event, logger) => {
    // The worker syncs Dependabot alerts on its own cadence.
    if (event.event === 'dependabot_alert') return;
    const parsed = parseGithubEvent({ event: event.event, deliveryId: event.deliveryId, payload: event.payload });
    if (!parsed) {
      logger?.warn('Platform GitHub: skipped a malformed legacy GitHub App event', { eventId: event.id });
      return;
    }
    if (handled.has(parsed.deliveryId)) {
      logger?.debug('Platform GitHub: skipped a replayed legacy GitHub App delivery', {
        deliveryId: parsed.deliveryId,
      });
      return;
    }
    const orgIds = await legacyOrgsFor(config, parsed);
    if (orgIds.length === 0) {
      logger?.debug('Platform GitHub: legacy GitHub App event is not for a legacy-mode linked repository', {
        eventId: event.id,
        deliveryId: parsed.deliveryId,
      });
      remember(handled, parsed.deliveryId);
      return;
    }
    await deliverGithubEvent(config.delivery, parsed, orgIds, logger);
    remember(handled, parsed.deliveryId);
  };
}

/** The orgs, still on the legacy app, whose linked repository and installation the event names. */
async function legacyOrgsFor(
  config: Pick<LegacyGithubEventsConfig, 'repositories' | 'modes'>,
  event: ParsedGithubWebhook,
): Promise<string[]> {
  const repositoryId = githubEventRepositoryId(event);
  const installationId = githubEventInstallationId(event);
  if (repositoryId === undefined || installationId === undefined) return [];
  const orgIds = new Set<string>();
  for (const link of await config.repositories.forRepository(repositoryId)) {
    if (link.installationId !== installationId) continue;
    for (const orgId of link.orgIds) {
      if ((await config.modes.get(orgId)).mode === 'legacy') orgIds.add(orgId);
    }
  }
  return [...orgIds];
}

function remember(keys: Set<string>, key: string): void {
  keys.add(key);
  if (keys.size > RECENT_DELIVERIES_LIMIT) keys.delete(keys.values().next().value!);
}
