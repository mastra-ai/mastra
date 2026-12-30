import type { ConnectClient } from '@mastra/connect';
import type { FactoryStorage, FactoryStorageOps } from '@mastra/core/storage';
import { Octokit } from '@octokit/rest';

import type { IntegrationStorage } from '../../../storage/domains/integrations/base.js';
import type {
  SourceControlInstallationLinks,
  SourceControlInstallationMove,
  SourceControlInstallationMoveConflict,
  SourceControlStorage,
} from '../../../storage/domains/source-control/base.js';
import { changeRequestTargetKey } from '../../github/subscriptions.js';
import type { GithubSignalSubscriptionData } from '../../github/subscriptions.js';
import type { LinkOrgConnectionsResult, PlatformConnection } from '../foundation/connect-binding.js';
import { logPlatformWarn } from '../logging.js';
import { platformErrorMessage } from '../platform-connect.js';
import { FACTORY_GITHUB_PROVIDER_KEY } from './connect-events.js';
import type { GithubConnectTokens } from './connect-tokens.js';
import { PlatformGithubModes } from './mode.js';
import type { PlatformGithubConnectInstallation, PlatformGithubModeRecord, PlatformGithubModeStorage } from './mode.js';

/** What one Mastra GitHub App connection reaches on GitHub. */
export interface GithubAppInstallationScan {
  connectionId: string;
  installationId: number | null;
  accountLogin: string | null;
  accountType: string | null;
  /** GitHub repository ids the installation can reach. */
  repositoryIds: ReadonlySet<string>;
  /** Why the installation could not be read, when it couldn't. */
  error?: string;
}

/** What stands between an org and the switch. Everything empty means it can switch. */
export interface GithubSwitchMissing {
  /** The app has no active connection at all. */
  app: boolean;
  /** Accounts the org's repositories come from that the app is not installed on. */
  accounts: Array<{ accountLogin: string }>;
  /** Repositories linked to a project that the app's installation can't reach. */
  repositories: Array<{ slug: string; githubRepositoryId: string; accountLogin: string }>;
  /** App connections whose installation could not be read. */
  unreadable: Array<{ connectionId: string; message: string }>;
}

export interface GithubSwitchPlan {
  ready: boolean;
  missing: GithubSwitchMissing;
  /** The installations the org records at the switch: every account the app is installed on. */
  installations: PlatformGithubConnectInstallation[];
  /** The storage moves the switch makes. */
  moves: SourceControlInstallationMove[];
  /**
   * Whether the switch moves anything the org has on the legacy app, so an admin must confirm it: a stored
   * installation with linked repositories, in whatever state its installation is, or a row the switch re-points.
   */
  moving: boolean;
}

/**
 * Plans an org's switch from the legacy app to the Mastra GitHub App on
 * Connect. Each account with repositories linked through the legacy app needs
 * the app installed, and its installation must reach every repository linked
 * to a project, matched by GitHub repository id.
 */
export function planGithubSwitch(input: {
  scans: readonly GithubAppInstallationScan[];
  legacy: readonly SourceControlInstallationLinks[];
}): GithubSwitchPlan {
  const missing: GithubSwitchMissing = {
    app: input.scans.length === 0,
    accounts: [],
    repositories: [],
    unreadable: [],
  };
  const byAccount = new Map<string, GithubAppInstallationScan>();
  for (const scan of input.scans) {
    if (scan.error !== undefined || scan.installationId === null || !scan.accountLogin) {
      missing.unreadable.push({
        connectionId: scan.connectionId,
        message: scan.error ?? 'The installation behind this connection could not be identified.',
      });
      continue;
    }
    byAccount.set(scan.accountLogin.toLowerCase(), scan);
  }

  const installations: PlatformGithubConnectInstallation[] = [...byAccount.values()].map(scan => ({
    accountLogin: scan.accountLogin!,
    ...(scan.accountType ? { accountType: scan.accountType } : {}),
    installationId: scan.installationId!,
    connectionId: scan.connectionId,
  }));

  const legacyByAccount = new Map<string, { accountLogin: string; rows: SourceControlInstallationLinks[] }>();
  for (const row of input.legacy) {
    const accountLogin = legacyAccount(row);
    const key = accountLogin.toLowerCase();
    const entry = legacyByAccount.get(key) ?? { accountLogin, rows: [] };
    entry.rows.push(row);
    legacyByAccount.set(key, entry);
  }

  const moves: SourceControlInstallationMove[] = [];
  for (const [key, { accountLogin, rows }] of legacyByAccount) {
    const scan = byAccount.get(key);
    // A row Factory kept after the legacy app left its account has nothing to move.
    if (!scan && rows.some(row => row.linkedRepositories.length > 0)) missing.accounts.push({ accountLogin });
    for (const row of rows) {
      for (const repository of row.linkedRepositories) {
        if (!scan?.repositoryIds.has(repository.externalId)) {
          missing.repositories.push({ slug: repository.slug, githubRepositoryId: repository.externalId, accountLogin });
        }
      }
    }
    const installation = installations.find(candidate => candidate.accountLogin.toLowerCase() === key);
    if (!installation) continue;
    const legacyInstallationIds = rows
      .map(row => Number(row.installation.externalId))
      .filter(id => Number.isSafeInteger(id) && id !== installation.installationId);
    if (legacyInstallationIds.length > 0) installation.legacyInstallationIds = legacyInstallationIds;
    moves.push({
      externalId: String(installation.installationId),
      installationIds: rows.map(row => row.installation.id),
      accountName: installation.accountLogin,
      ...(installation.accountType ? { accountType: installation.accountType } : {}),
    });
  }

  const ready =
    !missing.app &&
    missing.accounts.length === 0 &&
    missing.repositories.length === 0 &&
    missing.unreadable.length === 0;
  const moving = moves.length > 0 || input.legacy.some(row => row.linkedRepositories.length > 0);
  return { ready, missing, installations, moves, moving };
}

/**
 * The installations an org may switch to and record. Every tenant sees the
 * project's app connections, so an org only gets connections it claimed,
 * installations it already recorded, and readable installations on an account
 * it has on the legacy app; anything else is another org's.
 */
export function ownedScans(input: {
  scans: readonly GithubAppInstallationScan[];
  claimed: ReadonlySet<string>;
  legacy: readonly SourceControlInstallationLinks[];
  recorded?: readonly PlatformGithubConnectInstallation[];
}): GithubAppInstallationScan[] {
  const accounts = new Set(input.legacy.map(row => legacyAccount(row).toLowerCase()));
  const recorded = new Set((input.recorded ?? []).map(installation => installation.installationId));
  // A recorded connection that now reports another installation on the same account is that account's reinstall.
  const recordedAccounts = new Set(
    (input.recorded ?? []).map(installation => `${installation.connectionId}\u0000${installation.accountLogin.toLowerCase()}`),
  );
  return input.scans.filter(
    scan =>
      input.claimed.has(scan.connectionId) ||
      (scan.installationId !== null && recorded.has(scan.installationId)) ||
      (scan.error === undefined &&
        scan.accountLogin !== null &&
        (accounts.has(scan.accountLogin.toLowerCase()) ||
          recordedAccounts.has(`${scan.connectionId}\u0000${scan.accountLogin.toLowerCase()}`))),
  );
}

/** The account a legacy installation row belongs to: its recorded name, else its repositories' owner. */
/**
 * The connections worth scanning for an org: each scan mints a token and lists
 * the installation's repositories, so another org's connection on an account
 * `ownedScans` couldn't keep isn't read. A connection with no account label
 * is read, as its account is only known once scanned.
 */
function scannable(
  connections: readonly PlatformConnection[],
  input: {
    claimed: ReadonlySet<string>;
    legacy: readonly SourceControlInstallationLinks[];
    recorded?: readonly PlatformGithubConnectInstallation[];
  },
): PlatformConnection[] {
  const recorded = input.recorded ?? [];
  const accounts = new Set([
    ...input.legacy.map(row => legacyAccount(row).toLowerCase()),
    ...recorded.map(installation => installation.accountLogin.toLowerCase()),
  ]);
  const recordedConnections = new Set(recorded.map(installation => installation.connectionId));
  return connections.filter(
    connection =>
      input.claimed.has(connection.id) ||
      recordedConnections.has(connection.id) ||
      !connection.accountLabel ||
      accounts.has(connection.accountLabel.toLowerCase()),
  );
}

function legacyAccount(row: SourceControlInstallationLinks): string {
  if (row.installation.accountName) return row.installation.accountName;
  const owner = row.linkedRepositories[0]?.slug.split('/')[0];
  return owner || `installation ${row.installation.externalId}`;
}

/** An app connection's state, as the switch card shows it. */
export interface GithubSwitchConnection {
  id: string;
  status: PlatformConnection['status'];
  accountLogin: string | null;
}

export interface GithubSwitchStatus {
  mode: PlatformGithubModeRecord['mode'];
  switchedAt: number | null;
  connections: GithubSwitchConnection[];
  /**
   * The org's active app connections, made through Mastra Connect elsewhere,
   * that aren't linked to this Factory's project yet; one can be used instead
   * of installing the app again.
   */
  available: GithubSwitchConnection[];
  /** Absent once the org has switched. */
  plan?: GithubSwitchPlan;
}

export type GithubUseConnectionResult =
  { status: 'linked' } | { status: 'not_found' } | { status: 'not_linked'; reason: string };

export type GithubSwitchResult =
  | { status: 'switched'; record: PlatformGithubModeRecord; plan: GithubSwitchPlan }
  | { status: 'already_switched'; record: PlatformGithubModeRecord }
  | { status: 'blocked'; plan: GithubSwitchPlan }
  | { status: 'conflict'; conflicts: SourceControlInstallationMoveConflict[] };

/** How often a switched org's installations are re-read from the apps. */
const REFRESH_INTERVAL_MS = 5 * 60_000;

export interface PlatformGithubSwitchOptions {
  integrationId: string;
  connect: ConnectClient;
  tokens: Pick<GithubConnectTokens, 'installationGrant'>;
  /** The project's app connections, read fresh. */
  listConnections: () => Promise<PlatformConnection[]>;
  /** The org's own `github` connections missing from a project listing, and linking one to the project. */
  orgConnections: {
    unlinked: (projectConnections: readonly PlatformConnection[]) => Promise<PlatformConnection[]>;
    link: (connectionId: string) => Promise<LinkOrgConnectionsResult>;
  };
  modes: PlatformGithubModes;
  /** Factory storage, once the routes are mounted; a switched org's installations refresh only with it. */
  storage?: () => FactoryStorage | undefined;
  githubApiUrl?: string;
  now?: () => number;
}

/**
 * Moves an org from the legacy GitHub App to the Mastra GitHub App on Connect. The
 * preconditions are checked before the transaction and again inside it,
 * against rows read under lock, so a repository linked in between can't be
 * left behind and two switches can't both move the same installations.
 */
export class PlatformGithubSwitch {
  readonly #options: PlatformGithubSwitchOptions;
  readonly #refreshedAt = new Map<string, number>();

  constructor(options: PlatformGithubSwitchOptions) {
    this.#options = options;
  }

  async status(storage: FactoryStorage, orgId: string): Promise<GithubSwitchStatus> {
    const [record, listed] = await Promise.all([this.#options.modes.get(orgId), this.#options.listConnections()]);
    const connections = appConnections(listed);
    const claimed = await this.#claimed(orgId, connections);
    const base = (owned: Iterable<string>) => {
      const ids = new Set([...claimed, ...owned]);
      return {
        mode: record.mode,
        switchedAt: record.switchedAt ?? null,
        connections: connections.filter(connection => ids.has(connection.id)).map(switchConnection),
      };
    };
    const available = (await this.#available(listed, orgId)).map(switchConnection);
    if (record.mode === 'connect') {
      return { ...base((record.installations ?? []).map(installation => installation.connectionId)), available };
    }
    const legacy = await this.#sourceControl(storage).installationsWithLinkedRepositories(storage.ops, {
      integrationId: this.#options.integrationId,
      orgId,
    });
    const scans = ownedScans({ scans: await this.#scan(scannable(connections, { claimed, legacy })), claimed, legacy });
    return {
      ...base(scans.map(scan => scan.connectionId)),
      available,
      plan: planGithubSwitch({ scans, legacy }),
    };
  }

  async switch(storage: FactoryStorage, input: { orgId: string; userId: string }): Promise<GithubSwitchResult> {
    const current = await this.#options.modes.get(input.orgId);
    if (current.mode === 'connect') return { status: 'already_switched', record: current };
    const connections = await this.#appConnections();
    const sourceControl = this.#sourceControl(storage);
    const scope = { integrationId: this.#options.integrationId, orgId: input.orgId };
    const [claimed, precheckLegacy] = await Promise.all([
      this.#claimed(input.orgId, connections),
      sourceControl.installationsWithLinkedRepositories(storage.ops, scope),
    ]);
    const all = await this.#scan(scannable(connections, { claimed, legacy: precheckLegacy }));
    const precheck = planGithubSwitch({ scans: ownedScans({ scans: all, claimed, legacy: precheckLegacy }), legacy: precheckLegacy });
    if (!precheck.ready) return { status: 'blocked', plan: precheck };

    const integrations = storage.getDomain<IntegrationStorage>('integrations');
    const result = await storage.withTransaction(async (ops): Promise<GithubSwitchResult> => {
      const legacy = await sourceControl.installationsWithLinkedRepositories(ops, { ...scope, lock: true });
      const modes = this.#transactionModes(integrations, ops);
      const record = await modes.get(input.orgId);
      if (record.mode === 'connect') return { status: 'already_switched', record };
      const plan = planGithubSwitch({ scans: ownedScans({ scans: all, claimed, legacy }), legacy });
      if (!plan.ready) return { status: 'blocked', plan };
      const { conflicts } = await sourceControl.moveInstallations(ops, { ...scope, moves: plan.moves });
      if (conflicts.length > 0) return { status: 'conflict', conflicts };
      // Pull request subscriptions are keyed by installation: move them with it, or they'd never wake again.
      const moved = new Map<string, string>();
      for (const installation of plan.installations) {
        for (const legacyId of installation.legacyInstallationIds ?? []) {
          moved.set(String(legacyId), String(installation.installationId));
        }
      }
      await integrations
        .forIntegration<unknown, unknown, GithubSignalSubscriptionData>(this.#options.integrationId, ops)
        .subscriptions.rekey(input.orgId, row => {
          const installationExternalId = moved.get(row.data.installationExternalId);
          if (!installationExternalId) return null;
          const data = { ...row.data, installationExternalId };
          return { targetKey: changeRequestTargetKey(data), data };
        });
      const saved = await modes.saveConnect(input.orgId, {
        switchedAt: (this.#options.now ?? Date.now)(),
        switchedBy: input.userId,
        installations: plan.installations,
      });
      return { status: 'switched', record: saved, plan };
      // Serializable: a new org has no rows to lock, so two switches would otherwise both read `legacy`.
    }, { isolationLevel: 'serializable' });
    this.#options.modes.invalidate(input.orgId);
    if (result.status === 'switched') {
      sourceControl.linkedRepositoriesChanged({ integrationId: this.#options.integrationId, local: true });
    }
    return result;
  }

  /**
   * Records the accounts the app was installed on since a switched org's
   * switch, and a reconnected installation's new connections. Never removes
   * one: an uninstalled app's installation fails as inactive instead. An
   * account's new installation replaces its old one in the org's project
   * links and pull request subscriptions, so the new one's webhooks reach them.
   * Re-reads at most every few minutes per org; returns the record in force.
   */
  async refresh(orgId: string): Promise<PlatformGithubModeRecord> {
    const record = await this.#options.modes.get(orgId);
    const now = (this.#options.now ?? Date.now)();
    const storage = this.#options.storage?.();
    if (
      !storage ||
      record.mode !== 'connect' ||
      now - (this.#refreshedAt.get(orgId) ?? -Infinity) < REFRESH_INTERVAL_MS
    ) {
      return record;
    }
    const connections = await this.#appConnections();
    const claimed = await this.#claimed(orgId, connections);
    const all = await this.#scan(scannable(connections, { claimed, legacy: [], recorded: record.installations }));
    const integrations = storage.getDomain<IntegrationStorage>('integrations');
    const sourceControl = this.#sourceControl(storage);
    const scope = { integrationId: this.#options.integrationId, orgId };
    // Merged into the record read in the transaction, so two refreshes can't save over each other.
    const result = await storage.withTransaction(
      async ops => {
        const modes = this.#transactionModes(integrations, ops);
        const fresh = await modes.get(orgId);
        if (fresh.mode !== 'connect' || fresh.switchedAt === undefined) {
          return { record: fresh, unreadable: false, moved: false };
        }
        const recorded = fresh.installations ?? [];
        const scans = ownedScans({ scans: all, claimed, legacy: [], recorded });
        const unreadable = scans.some(scan => scan.error !== undefined);
        const { installations: found } = planGithubSwitch({ scans, legacy: [] });
        const merged = recorded.map(installation => {
          const current = found.find(candidate => candidate.installationId === installation.installationId);
          return current ? { ...installation, connectionId: current.connectionId } : installation;
        });
        for (const installation of found) {
          if (!recorded.some(candidate => candidate.installationId === installation.installationId)) {
            merged.push(installation);
          }
        }
        // A recorded installation GitHub no longer reports, on an account it now reports another installation
        // for, was reinstalled: GitHub has one per account. That holds on later refreshes too, so a move that
        // conflicted is tried again.
        const replaced = new Map<string, string>();
        for (const previous of recorded) {
          if (found.some(candidate => candidate.installationId === previous.installationId)) continue;
          const account = previous.accountLogin.toLowerCase();
          const replacement = found.find(candidate => candidate.accountLogin.toLowerCase() === account);
          if (replacement) replaced.set(String(previous.installationId), String(replacement.installationId));
        }
        const move =
          replaced.size > 0 ? await this.#moveReinstalled(ops, integrations, sourceControl, scope, replaced) : 'none';
        const moved = move === 'moved';
        // GitHub dropped a replaced installation; keeping it would bring back the row just moved off it. One whose
        // move conflicted stays, so the next refresh moves it once the conflict is cleared.
        const kept =
          move === 'conflict'
            ? merged
            : merged.filter(installation => !replaced.has(String(installation.installationId)));
        const changed =
          kept.length !== recorded.length ||
          kept.some(
            installation =>
              recorded.find(candidate => candidate.installationId === installation.installationId)?.connectionId !==
              installation.connectionId,
          );
        if (!changed) return { record: fresh, unreadable, moved };
        const saved = await modes.saveConnect(orgId, {
          switchedAt: fresh.switchedAt,
          ...(fresh.switchedBy ? { switchedBy: fresh.switchedBy } : {}),
          installations: kept,
        });
        return { record: saved, unreadable, moved };
      },
      { isolationLevel: 'serializable' },
    );
    this.#options.modes.invalidate(orgId);
    // A connection that couldn't be read is retried on the next load, not five minutes later.
    if (!result.unreadable) this.#refreshedAt.set(orgId, now);
    if (result.moved) sourceControl.linkedRepositoriesChanged({ integrationId: this.#options.integrationId, local: true });
    return result.record;
  }

  /**
   * Re-points the org's installation rows from each reinstalled installation
   * to its replacement, and its pull request subscriptions with them, as the
   * switch does. A move that would put something on an installation twice is
   * skipped and reported as a conflict, so the next refresh tries it again;
   * repository access still recovers on its first refused token meanwhile.
   */
  async #moveReinstalled(
    ops: FactoryStorageOps,
    integrations: IntegrationStorage,
    sourceControl: SourceControlStorage,
    scope: { integrationId: string; orgId: string },
    replaced: ReadonlyMap<string, string>,
  ): Promise<'moved' | 'none' | 'conflict'> {
    const rows = await sourceControl.installationsWithLinkedRepositories(ops, { ...scope, lock: true });
    const moves = new Map<string, SourceControlInstallationMove>();
    for (const row of rows) {
      const externalId = replaced.get(row.installation.externalId);
      if (!externalId) continue;
      const move = moves.get(externalId) ?? { externalId, installationIds: [], accountName: row.installation.accountName };
      move.installationIds.push(row.installation.id);
      moves.set(externalId, move);
    }
    if (moves.size === 0) return 'none';
    const { conflicts } = await sourceControl.moveInstallations(ops, { ...scope, moves: [...moves.values()] });
    if (conflicts.length > 0) {
      logPlatformWarn("Could not move a reinstalled GitHub app installation's links", { orgId: scope.orgId, conflicts });
      return 'conflict';
    }
    await integrations
      .forIntegration<unknown, unknown, GithubSignalSubscriptionData>(scope.integrationId, ops)
      .subscriptions.rekey(scope.orgId, row => {
        const installationExternalId = replaced.get(row.data.installationExternalId);
        if (!installationExternalId) return null;
        const data = { ...row.data, installationExternalId };
        return { targetKey: changeRequestTargetKey(data), data };
      });
    return 'moved';
  }

  #transactionModes(integrations: IntegrationStorage, ops: FactoryStorageOps): PlatformGithubModes {
    return new PlatformGithubModes(
      () => integrations.forIntegration(this.#options.integrationId, ops) as unknown as PlatformGithubModeStorage,
      { cacheTtlMs: 0 },
    );
  }

  /**
   * Links one of the org's app connections, made through Mastra Connect
   * elsewhere, to this Factory's project, and claims it for the Factory org
   * that chose it. Only a connection the org has and the project doesn't is
   * linked, even one someone detached before.
   */
  async useConnection(orgId: string, connectionId: string): Promise<GithubUseConnectionResult> {
    const listed = await this.#options.listConnections();
    const owner = (await this.#options.modes.connectionOwners([connectionId])).get(connectionId);
    // Already linked and the org's: an earlier attempt linked it, so it's done.
    if (owner === orgId && appConnections(listed).some(connection => connection.id === connectionId)) {
      return { status: 'linked' };
    }
    const available = await this.#options.orgConnections.unlinked(listed);
    if (!available.some(connection => isUsable(connection) && connection.id === connectionId)) {
      return { status: 'not_found' };
    }
    // Claimed before it's linked, so a failed link leaves a claim a retry finishes, never a link nobody owns.
    if (!(await this.#options.modes.claimConnection(orgId, connectionId))) return { status: 'not_found' };
    const result = await this.#options.orgConnections.link(connectionId);
    if (result.linked.includes(connectionId)) return { status: 'linked' };
    const reason = result.needsLinking.find(entry => entry.connectionId === connectionId)?.reason;
    return { status: 'not_linked', reason: reason ?? 'The connection could not be linked to this Factory.' };
  }

  /**
   * The org's usable app connections the project listing doesn't have, less
   * any another Factory org owns; none when the org can't be read.
   */
  async #available(projectConnections: readonly PlatformConnection[], orgId: string): Promise<PlatformConnection[]> {
    let unlinked: PlatformConnection[];
    try {
      unlinked = (await this.#options.orgConnections.unlinked(projectConnections)).filter(isUsable);
    } catch (error) {
      logPlatformWarn("Could not read the org's GitHub app connections", { error: platformErrorMessage(error) });
      return [];
    }
    const owners = await this.#options.modes.connectionOwners(unlinked.map(connection => connection.id));
    return unlinked.filter(connection => (owners.get(connection.id) ?? orgId) === orgId);
  }

  #sourceControl(storage: FactoryStorage): SourceControlStorage {
    return storage.getDomain<SourceControlStorage>('source-control');
  }

  async #claimed(orgId: string, connections: readonly PlatformConnection[]): Promise<Set<string>> {
    const owners = await this.#options.modes.connectionOwners(connections.map(connection => connection.id));
    return new Set([...owners].filter(([, owner]) => owner === orgId).map(([id]) => id));
  }

  async #appConnections(): Promise<PlatformConnection[]> {
    return appConnections(await this.#options.listConnections());
  }

  /** Reads what each active app connection's installation is and reaches. */
  async #scan(connections: readonly PlatformConnection[]): Promise<GithubAppInstallationScan[]> {
    return Promise.all(
      connections.filter(connection => connection.status === 'active').map(connection => this.#scanOne(connection)),
    );
  }

  async #scanOne(connection: PlatformConnection): Promise<GithubAppInstallationScan> {
    const empty = { connectionId: connection.id, repositoryIds: new Set<string>() };
    try {
      // The installation the token was minted for: a reinstall can move the connection's mid-scan.
      const { token, installationId } = await this.#options.tokens.installationGrant(connection.id);
      const octokit = new Octokit({
        auth: token,
        request: { timeout: 15_000 },
        log: { debug: () => {}, info: () => {}, warn: console.warn, error: () => {} },
        ...(this.#options.githubApiUrl ? { baseUrl: this.#options.githubApiUrl } : {}),
      });
      const repositories = await octokit.paginate('GET /installation/repositories', { per_page: 100 });
      const owner = repositories[0]?.owner;
      return {
        ...empty,
        installationId,
        accountLogin: owner?.login ?? connection.accountLabel,
        accountType: owner?.type ?? null,
        repositoryIds: new Set(repositories.map(repository => String(repository.id))),
      };
    } catch (error) {
      return {
        ...empty,
        installationId: null,
        accountLogin: null,
        accountType: null,
        error: platformErrorMessage(error),
      };
    }
  }
}

/** The org-wide `github` connections among `connections`; an end user's own connection is never one. */
function appConnections(connections: readonly PlatformConnection[]): PlatformConnection[] {
  return connections.filter(
    connection => connection.resourceId === null && connection.integrationId === FACTORY_GITHUB_PROVIDER_KEY,
  );
}

function isUsable(connection: PlatformConnection): boolean {
  return connection.status === 'active';
}

function switchConnection(connection: PlatformConnection): GithubSwitchConnection {
  return { id: connection.id, status: connection.status, accountLogin: connection.accountLabel };
}
