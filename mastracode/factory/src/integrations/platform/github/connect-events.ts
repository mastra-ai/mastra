import type { ParsedGithubWebhook } from '../../github/webhook.js';
import type { PlatformConnectEventDelivery } from '../foundation/index.js';
import { deliverGithubEvent, githubEventInstallationId, githubEventRepositoryId, parseGithubEvent } from './events.js';
import type { GithubEventDeliveryConfig, GithubEventLogger } from './events.js';
import type { LinkedGithubRepositories } from './linked-repositories.js';
import type { PlatformGithubModeRecord, PlatformGithubModes } from './mode.js';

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
  /** Runs a deferred attempt later; tests pass their own. */
  schedule?: (run: () => void, delayMs: number) => void;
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
  const schedule =
    config.schedule ??
    ((run: () => void, delayMs: number) => {
      setTimeout(run, delayMs).unref?.();
    });
  /** When each org's mode was last read from storage, for an event it was left out of. */
  const checkedAt = new Map<string, number>();
  const checkedBefore = (orgId: string, timestamp: number) =>
    (checkedAt.get(orgId) ?? Number.NEGATIVE_INFINITY) < timestamp;
  const sinceCheck = (orgId: string) => now() - (checkedAt.get(orgId) ?? Number.NEGATIVE_INFINITY);

  /**
   * Re-reads the orgs' modes; a check counts only once its read succeeded, so a
   * retry after a failed one reads again. Links are re-read when an org's
   * current mode says it's served by this connection, yet its links didn't let
   * the event through: they still name the installation it had before.
   */
  const recheck = async (orgIds: readonly string[], parsed: ParsedGithubWebhook, connectionId: string) => {
    const installationId = githubEventInstallationId(parsed);
    let served = false;
    for (const orgId of orgIds) {
      const at = now();
      config.modes.invalidate(orgId);
      const record = await config.modes.get(orgId);
      checkedAt.set(orgId, at);
      if (servesConnection(record, installationId, connectionId)) served = true;
    }
    if (served) config.repositories.invalidate();
    return served;
  };

  /**
   * The rest of an event, for orgs its re-read spacing left out: run once the
   * spacing passes, delivered only to those orgs, so none is woken twice.
   * Kept in memory: a replica that stops first loses it.
   */
  const defer = (orgIds: string[], parsed: ParsedGithubWebhook, event: PlatformConnectEventDelivery) => {
    const delayMs = Math.max(0, ...orgIds.map(orgId => STALE_REFRESH_INTERVAL_MS - sinceCheck(orgId)));
    schedule(() => {
      void (async () => {
        const stale = orgIds.filter(orgId => checkedBefore(orgId, event.timestamp));
        if (stale.length > 0) await recheck(stale, parsed, event.connectionId);
        const accepted = (await acceptConnectGithubEvent(config, parsed, event.connectionId, event.timestamp)).filter(
          orgId => orgIds.includes(orgId),
        );
        if (accepted.length === 0) return;
        await deliverGithubEvent(config.delivery, parsed, accepted, config.logger, `${event.connectionId}:deferred`);
      })().catch(error =>
        config.logger?.error('Platform GitHub: a deferred Connect GitHub event failed', {
          deliveryId: parsed.deliveryId,
          orgIds,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }, delayMs);
  };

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
    // a time, so a wait here would hold every later one. An org the spacing leaves out gets the event later.
    const unchecked = (await linkedOrgsLeftOut(config, parsed, orgIds)).filter(orgId =>
      checkedBefore(orgId, event.timestamp),
    );
    const due = unchecked.filter(orgId => sinceCheck(orgId) >= STALE_REFRESH_INTERVAL_MS);
    if (due.length > 0 && (await recheck(due, parsed, event.connectionId))) {
      orgIds = await acceptConnectGithubEvent(config, parsed, event.connectionId, event.timestamp);
    }
    const waiting = unchecked.filter(orgId => !due.includes(orgId));
    if (waiting.length > 0) defer(waiting, parsed, event);
    if (orgIds.length === 0) {
      logger?.debug('Platform GitHub: Connect GitHub event is not for a switched org’s linked repository', {
        eventId: event.id,
        deliveryId: parsed.deliveryId,
      });
      remember(handled, key);
      return;
    }
    await deliverGithubEvent(config.delivery, parsed, orgIds, logger, event.connectionId);
    remember(handled, key);
  };
}

/** Whether the org's switch record has this connection serving the event's installation. */
function servesConnection(
  record: PlatformGithubModeRecord,
  installationId: number | undefined,
  connectionId: string,
): boolean {
  return (
    record.mode === 'connect' &&
    installationId !== undefined &&
    !!record.installations?.some(
      installation => installation.installationId === installationId && installation.connectionId === connectionId,
    )
  );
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
