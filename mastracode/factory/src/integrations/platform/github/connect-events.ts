import type { ParsedGithubWebhook } from '../../github/webhook.js';
import type { PlatformConnectEventDelivery } from '../foundation/index.js';
import { deliverGithubEvent, githubEventInstallationId, githubEventRepositoryId, parseGithubEvent } from './events.js';
import type { GithubEventDeliveryConfig, GithubEventLogger } from './events.js';
import type { LinkedGithubRepositories } from './linked-repositories.js';
import type { PlatformGithubModes } from './mode.js';

/** The Connect provider whose GitHub App installation serves an org's GitHub after its switch. */
export const FACTORY_GITHUB_PROVIDER_KEY = 'github';
const RECENT_DELIVERIES_LIMIT = 1_000;
/** The least time between re-reads of one org's mode, for events its linked repositories send it can't take. */
const STALE_REFRESH_INTERVAL_MS = 5_000;

export interface ConnectGithubEventsConfig {
  delivery: GithubEventDeliveryConfig;
  repositories: LinkedGithubRepositories;
  modes: PlatformGithubModes;
  /** A Dependabot alert changed: re-sync alerts soon (requests are debounced). */
  onDependabotAlert?(): void;
  logger?: GithubEventLogger;
  now?: () => number;
}

/**
 * Handles `github` webhooks, for orgs that switched to the Connect
 * GitHub App. Events from before an org's switch are the legacy GitHub
 * App's; events the platform couldn't verify are never acted on.
 */
export function connectGithubEventHandler(
  config: ConnectGithubEventsConfig,
): (event: PlatformConnectEventDelivery) => Promise<void> {
  const handled = new Set<string>();
  const now = config.now ?? Date.now;
  const checkedAt = new Map<string, number>();
  return async event => {
    const logger = config.logger;
    if (event.provider !== FACTORY_GITHUB_PROVIDER_KEY) {
      logger?.debug('Platform GitHub: ignored a connect event from another provider', {
        eventId: event.id,
        provider: event.provider,
      });
      return;
    }
    if (event.unverified) {
      logger?.warn('Platform GitHub: dropped an unverified Connect GitHub event', {
        eventId: event.id,
        eventType: event.eventType,
      });
      return;
    }
    const name = event.eventType.split('.')[0];
    if (name === 'dependabot_alert') {
      config.onDependabotAlert?.();
      return;
    }
    const parsed = event.payloadParseError
      ? null
      : parseGithubEvent({ event: name, deliveryId: event.dedupeKey, payload: event.payload });
    if (!parsed) {
      logger?.debug('Platform GitHub: skipped a Connect GitHub event Factory does not handle', {
        eventId: event.id,
        eventType: event.eventType,
      });
      return;
    }
    // One GitHub delivery can reach Factory through more than one connection, and only one serves the org.
    const key = `github:${event.connectionId}:${parsed.deliveryId}`;
    if (handled.has(key)) {
      logger?.debug('Platform GitHub: skipped a replayed Connect GitHub delivery', { deliveryId: parsed.deliveryId });
      return;
    }
    let orgIds = await acceptConnectGithubEvent(config, parsed, event.connectionId, event.timestamp);
    // Another replica may have just switched an org that links the repository: its link and mode changes reach
    // this one's caches by broadcast, which can lag the event. An org's switch comes before the events it
    // applies to, so an org's mode read after the event happened is current for it. Before leaving an org out,
    // re-read its mode, at most once per interval and without waiting: events on a connection are handled one at
    // a time, so a wait here would hold every later one. Links are re-read only once an org turns out switched.
    const recheck = (await linkedOrgsLeftOut(config, parsed, orgIds)).filter(
      orgId =>
        (checkedAt.get(orgId) ?? Number.NEGATIVE_INFINITY) < event.timestamp &&
        now() - (checkedAt.get(orgId) ?? Number.NEGATIVE_INFINITY) >= STALE_REFRESH_INTERVAL_MS,
    );
    let reaccept = false;
    let relink = false;
    for (const orgId of recheck) {
      checkedAt.set(orgId, now());
      const before = await config.modes.get(orgId);
      config.modes.invalidate(orgId);
      if ((await config.modes.get(orgId)).mode !== 'connect') continue;
      reaccept = true;
      // A switch re-points the org's links to the app's installation.
      if (before.mode !== 'connect') relink = true;
    }
    if (relink) config.repositories.invalidate();
    if (reaccept) orgIds = await acceptConnectGithubEvent(config, parsed, event.connectionId, event.timestamp);
    if (orgIds.length === 0) {
      logger?.debug('Platform GitHub: Connect GitHub event is not for a switched org’s linked repository', {
        eventId: event.id,
        deliveryId: parsed.deliveryId,
      });
      remember(handled, key);
      return;
    }
    await deliverGithubEvent(config.delivery, parsed, orgIds, logger);
    remember(handled, key);
  };
}

/**
 * The orgs that switched to the installation the event came through, by the
 * connection serving that installation, and link its repository.
 */
async function acceptConnectGithubEvent(
  config: Pick<ConnectGithubEventsConfig, 'repositories' | 'modes'>,
  event: ParsedGithubWebhook,
  connectionId: string,
  timestamp: number,
): Promise<string[]> {
  const repositoryId = githubEventRepositoryId(event);
  const installationId = githubEventInstallationId(event);
  if (repositoryId === undefined || installationId === undefined) return [];
  const accepted = new Set<string>();
  for (const link of await config.repositories.forRepository(repositoryId)) {
    if (link.installationId !== installationId) continue;
    for (const orgId of link.orgIds) {
      const record = await config.modes.get(orgId);
      if (record.mode !== 'connect' || record.switchedAt === undefined || timestamp < record.switchedAt) continue;
      const serves = record.installations?.some(
        installation => installation.installationId === installationId && installation.connectionId === connectionId,
      );
      if (serves) accepted.add(orgId);
    }
  }
  return [...accepted];
}

/** The orgs linking the event's repository, through any installation, that are not among `orgIds`. */
async function linkedOrgsLeftOut(
  config: Pick<ConnectGithubEventsConfig, 'repositories'>,
  event: ParsedGithubWebhook,
  orgIds: readonly string[],
): Promise<string[]> {
  const repositoryId = githubEventRepositoryId(event);
  if (repositoryId === undefined) return [];
  const accepted = new Set(orgIds);
  const links = await config.repositories.forRepository(repositoryId);
  return [...new Set(links.flatMap(link => link.orgIds))].filter(orgId => !accepted.has(orgId));
}

function remember(keys: Set<string>, key: string): void {
  keys.add(key);
  if (keys.size > RECENT_DELIVERIES_LIMIT) keys.delete(keys.values().next().value!);
}
