import { FactoryStorageDomain, UniqueViolationError } from '@mastra/core/storage';
import type { CollectionListOptions, CollectionSchema, FactoryStorageOps } from '@mastra/core/storage';

import { AnnouncedLists } from '../../announced-lists.js';
import type { ProjectListScope } from '../../announced-lists.js';
import { FACTORY_PROJECTS_SCHEMA } from '../projects/base.js';

const FACTORY_PROJECTS = 'factory_projects';

const INSTALLATIONS = 'source_control_installations';
const REPOSITORIES = 'source_control_repositories';
const CONNECTIONS = 'factory_project_source_control_connections';
const PROJECT_REPOSITORIES = 'factory_project_repositories';
const SESSIONS = 'source_control_sessions';
const SESSION_REPOSITORIES = 'source_control_session_repositories';

/**
 * The user already holds this branch in a session of the same factory on
 * another repository link, so the insert hit the factory-wide unique index.
 * Reuse is keyed by the link, so that session is not this one to reuse.
 */
export class SessionBranchHeldError extends Error {
  readonly branch: string;
  readonly sessionId: string;
  constructor(branch: string, sessionId: string) {
    super(
      `Branch ${branch} is already held by session ${sessionId} on another repository of this factory. ` +
        'Session branches are unique per user across a factory: name the branch per card, or delete that session.',
    );
    this.branch = branch;
    this.sessionId = sessionId;
    this.name = 'SessionBranchHeldError';
  }
}

/**
 * The user already holds the branch on this link in a session without this
 * factory's ownership, left by the factory migration. It is never reused and
 * cannot be replaced while it holds the branch.
 */
export class SessionOwnershipMismatchError extends Error {
  constructor(readonly sessionId: string) {
    super(`Session ${sessionId} already holds this branch but does not belong to this factory.`);
    this.name = 'SessionOwnershipMismatchError';
  }
}

export class SourceControlConnectionNotFoundError extends Error {
  constructor() {
    super('Project source-control connection not found for this organization and integration.');
    this.name = 'SourceControlConnectionNotFoundError';
  }
}

export const SOURCE_CONTROL_SCHEMAS: CollectionSchema[] = [
  {
    name: INSTALLATIONS,
    columns: {
      id: { type: 'uuid-pk' },
      integration_id: { type: 'text' },
      org_id: { type: 'text' },
      connected_by_user_id: { type: 'text' },
      external_id: { type: 'text' },
      account_name: { type: 'text', nullable: true },
      account_type: { type: 'text', nullable: true },
      provider_metadata: { type: 'json' },
      created_at: { type: 'timestamp' },
    },
    uniqueIndexes: [
      {
        name: 'source_control_installations_integration_org_external_unique',
        columns: ['integration_id', 'org_id', 'external_id'],
      },
    ],
  },
  {
    name: REPOSITORIES,
    columns: {
      id: { type: 'uuid-pk' },
      installation_id: { type: 'text' },
      external_id: { type: 'text' },
      slug: { type: 'text' },
      default_branch: { type: 'text', default: 'main' },
      provider_metadata: { type: 'json' },
      created_at: { type: 'timestamp' },
      updated_at: { type: 'timestamp' },
    },
    uniqueIndexes: [
      {
        name: 'source_control_repositories_installation_external_unique',
        columns: ['installation_id', 'external_id'],
      },
    ],
    indexes: [
      {
        name: 'source_control_repositories_installation_slug_idx',
        columns: ['installation_id', 'slug'],
      },
    ],
  },
  {
    name: CONNECTIONS,
    columns: {
      id: { type: 'uuid-pk' },
      factory_project_id: { type: 'text' },
      integration_id: { type: 'text' },
      installation_id: { type: 'text' },
      created_by_user_id: { type: 'text' },
      created_at: { type: 'timestamp' },
    },
    uniqueIndexes: [
      {
        name: 'factory_project_source_control_connections_project_integration_installation_unique',
        columns: ['factory_project_id', 'integration_id', 'installation_id'],
      },
    ],
    indexes: [
      {
        name: 'factory_project_source_control_connections_project_idx',
        columns: ['factory_project_id'],
      },
    ],
  },
  {
    name: PROJECT_REPOSITORIES,
    columns: {
      id: { type: 'uuid-pk' },
      connection_id: { type: 'text' },
      repository_id: { type: 'text' },
      branch: { type: 'text', nullable: true },
      setup_command: { type: 'text', nullable: true },
      teardown_command: { type: 'text', nullable: true },
      position: { type: 'integer', default: 0 },
      in_environment: { type: 'boolean', default: true },
      last_build_status: { type: 'text', default: 'unbuilt' },
      last_build_error: { type: 'text', nullable: true },
      created_at: { type: 'timestamp' },
      updated_at: { type: 'timestamp' },
    },
    uniqueIndexes: [
      {
        name: 'factory_project_repositories_connection_repository_unique',
        columns: ['connection_id', 'repository_id'],
      },
    ],
    indexes: [
      {
        name: 'factory_project_repositories_connection_idx',
        columns: ['connection_id'],
      },
    ],
  },
  {
    name: SESSIONS,
    columns: {
      id: { type: 'uuid-pk' },
      session_id: { type: 'text' },
      // The link the session is filed under (the position-1 link by default).
      // The PR tools, subscriptions, audit and work-item check still read it.
      project_repository_id: { type: 'text' },
      // Nullable so the column can be added to populated tables; filled by the
      // init() backfill and written by every `create` since.
      factory_project_id: { type: 'text', nullable: true },
      org_id: { type: 'text' },
      user_id: { type: 'text' },
      branch: { type: 'text' },
      base_branch: { type: 'text' },
      title: { type: 'text', nullable: true },
      visibility: { type: 'text', nullable: true },
      // The user session that started this one as a side session, if any.
      origin_session_id: { type: 'text', nullable: true },
      origin_thread_id: { type: 'text', nullable: true },
      // When the origin muted this side session's reports; null while it gets them.
      origin_muted_at: { type: 'timestamp', nullable: true },
      sandbox_id: { type: 'text', nullable: true },
      sandbox_workdir: { type: 'text', nullable: true },
      sandbox_user_id: { type: 'text', nullable: true },
      sandbox_actor_set: { type: 'boolean', nullable: true },
      sandbox_credential_mode: { type: 'text', nullable: true },
      materialized_at: { type: 'timestamp', nullable: true },
      first_message_at: { type: 'timestamp', nullable: true },
      first_meaningful_exec_at: { type: 'timestamp', nullable: true },
      // When the session's threads reached their Factory or owner memory resource.
      // Null only on sessions from before shared resources, until the startup migration moves them.
      resources_migrated_at: { type: 'timestamp', nullable: true },
      // When startup checked that the session's visibility matches its memory resource. New sessions start checked.
      visibility_checked_at: { type: 'timestamp', nullable: true },
      created_at: { type: 'timestamp' },
      updated_at: { type: 'timestamp' },
    },
    uniqueIndexes: [
      { name: 'source_control_sessions_session_id_unique', columns: ['session_id'] },
      {
        name: 'source_control_sessions_repository_user_branch_unique',
        columns: ['project_repository_id', 'user_id', 'branch'],
      },
      {
        name: 'source_control_sessions_project_user_branch_unique',
        columns: ['factory_project_id', 'user_id', 'branch'],
      },
    ],
    indexes: [
      { name: 'source_control_sessions_project_idx', columns: ['factory_project_id'] },
      { name: 'source_control_sessions_origin_idx', columns: ['origin_session_id'] },
    ],
  },
  {
    name: SESSION_REPOSITORIES,
    columns: {
      id: { type: 'uuid-pk' },
      session_id: { type: 'text' },
      project_repository_id: { type: 'text' },
      branch: { type: 'text' },
      change_request_id: { type: 'text', nullable: true },
      change_request_url: { type: 'text', nullable: true },
      pushed_at: { type: 'timestamp' },
      created_at: { type: 'timestamp' },
      updated_at: { type: 'timestamp' },
    },
    uniqueIndexes: [
      {
        name: 'source_control_session_repositories_session_link_unique',
        columns: ['session_id', 'project_repository_id'],
      },
    ],
    indexes: [{ name: 'source_control_session_repositories_session_idx', columns: ['session_id'] }],
  },
];

export type SourceControlProviderMetadata = Record<string, unknown>;

export interface SourceControlInstallation {
  id: string;
  integrationId: string;
  orgId: string;
  connectedByUserId: string;
  externalId: string;
  accountName: string | null;
  accountType: string | null;
  providerMetadata: SourceControlProviderMetadata;
  createdAt: Date;
}

export interface UpsertSourceControlInstallationInput {
  orgId: string;
  connectedByUserId: string;
  externalId: string;
  accountName?: string | null;
  accountType?: string | null;
  providerMetadata?: SourceControlProviderMetadata;
}

export interface SourceControlRepository {
  id: string;
  installationId: string;
  externalId: string;
  slug: string;
  defaultBranch: string;
  providerMetadata: SourceControlProviderMetadata;
  createdAt: Date;
  updatedAt: Date;
}

export interface UpsertSourceControlRepositoryInput {
  installationId: string;
  externalId: string;
  slug: string;
  defaultBranch: string;
  providerMetadata?: SourceControlProviderMetadata;
}

export interface ProjectSourceControlConnection {
  id: string;
  factoryProjectId: string;
  integrationId: string;
  installationId: string;
  createdByUserId: string;
  createdAt: Date;
}

export interface CreateProjectSourceControlConnectionInput {
  orgId: string;
  factoryProjectId: string;
  installationId: string;
  createdByUserId: string;
}

export type ProjectRepositoryBuildStatus = 'unbuilt' | 'configured' | 'failed';

export interface ProjectRepository {
  id: string;
  connectionId: string;
  repositoryId: string;
  branch: string | null;
  setupCommand: string | null;
  teardownCommand: string | null;
  /** 1-based order within the project's environment (display and setup order only). */
  position: number;
  /** Whether the repository is part of the project's sandbox environment. */
  inEnvironment: boolean;
  lastBuildStatus: ProjectRepositoryBuildStatus;
  lastBuildError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** A project's connection with its installation and its links, each link with the repository behind it. */
export interface ProjectConnectionWithRepositories extends ProjectSourceControlConnection {
  installation: SourceControlInstallation;
  /** `repository` is null when the repository row is gone or belongs to an installation outside the organization. */
  repositories: Array<ProjectRepository & { repository: SourceControlRepository | null }>;
}

export interface ExternalRepositoryProjectTarget {
  orgId: string;
  factoryProjectId: string;
  projectRepository: ProjectRepository;
}

/** External id pair identifying a repository linked to a factory project. */
export interface ConfiguredExternalRepositoryKey {
  installationExternalId: string;
  repositoryExternalId: string;
}

export interface LinkProjectRepositoryInput {
  orgId: string;
  connectionId: string;
  repositoryId: string;
  branch?: string | null;
  setupCommand?: string | null;
  teardownCommand?: string | null;
}

export interface UpdateProjectRepositoryInput {
  branch?: string | null;
  setupCommand?: string | null;
  teardownCommand?: string | null;
  position?: number;
  inEnvironment?: boolean;
}

export interface SetProjectRepositoryBuildStatusInput {
  orgId: string;
  id: string;
  status: ProjectRepositoryBuildStatus;
  error?: string | null;
}

/**
 * Who can open a session: 'org' sessions are visible to every member of the
 * owning organization, 'private' sessions only to their owner. Stored at
 * creation; rows created before the column existed read as 'org'.
 */
export type SourceControlSessionVisibility = 'org' | 'private';

export interface SourceControlSession {
  id: string;
  sessionId: string;
  /**
   * The repository link the session is filed under (the position-1 link by
   * default). The PR tools default to it, and subscriptions, audit and the
   * work-item check still read it; `sessionRepositories` records each
   * repository the session pushed to or opened a change request in, but
   * nothing reads those rows back yet. Moving the readers to them is a
   * follow-up; nullable now so that deletion is a column change only.
   */
  projectRepositoryId: string | null;
  /** The factory the session belongs to. Null only on rows the backfill could not resolve. */
  factoryProjectId: string | null;
  orgId: string;
  userId: string;
  /** Authenticated card starter: null for automation, undefined for ordinary/legacy sessions. */
  sandboxUserId?: string | null;
  branch: string;
  title: string | null;
  visibility: SourceControlSessionVisibility;
  /** The session that started this one as a side session; null otherwise. */
  originSessionId: string | null;
  /** The thread of `originSessionId` that started it. */
  originThreadId: string | null;
  /** When the origin muted this side session's reports; null while they are delivered. */
  originMutedAt: Date | null;
  baseBranch: string;
  sandboxId: string | null;
  sandboxWorkdir: string | null;
  sandboxCredentialMode?: 'vault' | 'token' | null;
  materializedAt: Date | null;
  /** When the first user message reached the session's agent. Write-once. */
  firstMessageAt: Date | null;
  /** When the agent's first successful sandbox exec finished. Write-once. */
  firstMeaningfulExecAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export function isSeenBy(session: Pick<SourceControlSession, 'visibility' | 'userId'>, viewerUserId: string): boolean {
  return session.visibility !== 'private' || session.userId === viewerUserId;
}

export interface CreateSourceControlSessionInput {
  sessionId: string;
  projectRepositoryId: string;
  /**
   * The factory the link's connection belongs to. It must match the link, so a
   * caller cannot file a session under another project. The stored value is
   * always read from the connection, so a fixture that omits it still gets the
   * right one.
   */
  factoryProjectId: string;
  orgId: string;
  userId: string;
  branch: string;
  title?: string | null;
  /** Defaults to 'org' when omitted, matching how NULL rows are read. */
  visibility?: SourceControlSessionVisibility;
  /** The session and thread that started this one as a side session. */
  origin?: { sessionId: string; threadId: string };
  baseBranch: string;
}

/** One repository a session pushed to; the branch and change request it holds there. */
export interface SourceControlSessionRepository {
  id: string;
  sessionId: string;
  projectRepositoryId: string;
  branch: string;
  changeRequestId: string | null;
  changeRequestUrl: string | null;
  pushedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Every optional field keeps the stored value when omitted, so a push after a
 * change request keeps the change request and a change request recorded after
 * a push keeps the pushed branch. `fallbackBranch` only matters on insert: the
 * column is not nullable, so a caller that records a change request for a
 * session with no row yet (raw `git push` + `gh pr create`) passes the head ref.
 */
export interface UpsertSessionRepositoryInput {
  sessionId: string;
  projectRepositoryId: string;
  branch?: string;
  fallbackBranch?: string;
  changeRequestId?: string | null;
  changeRequestUrl?: string | null;
  pushedAt?: Date;
}

export type SessionBranchKey =
  | { projectRepositoryId: string; userId: string; branch: string }
  | { factoryProjectId: string; userId: string; branch: string };
export type TransferSourceControlSessionOwnerResult =
  | {
      status: 'updated';
      session: SourceControlSession;
      /** With `releaseSandbox`: the VM id the transfer took off the session, null when it had none. */
      releasedSandboxId?: string | null;
    }
  | { status: 'conflict'; reason: 'stale_owner' | 'branch_owned'; session: SourceControlSession | null };

export interface LinkedRepositoriesChange {
  integrationId: string;
  /** False when another replica made the write. */
  local: boolean;
}

/** An installation with the repositories linked to a project. */
export interface SourceControlInstallationLinks {
  installation: SourceControlInstallation;
  linkedRepositories: SourceControlRepository[];
}

/** Moves installation rows onto one provider installation. */
export interface SourceControlInstallationMove {
  /** The provider installation the rows move to. */
  externalId: string;
  /** Installation row ids to move, in order; the first is re-pointed when the org has no row for `externalId`. */
  installationIds: string[];
  accountName?: string | null;
  accountType?: string | null;
}

/** Why a move was refused: it would put two copies of something on one installation. */
export type SourceControlInstallationMoveConflict =
  | { kind: 'repository'; externalId: string; repositorySlug: string }
  | { kind: 'project_connection'; externalId: string; factoryProjectId: string };

export interface SourceControlStorageHandle {
  readonly integrationId: string;
  /**
   * Fires after the set of repositories linked to projects may have changed
   * for this integration, on this replica or (once the factory has wired the
   * event bus) another one. Returns a function that removes the listener.
   */
  onLinkedRepositoriesChanged(listener: () => void): () => void;
  /** False once the factory failed to share these changes between replicas. */
  linkedRepositoryChangesShared(): boolean;
  readonly installations: {
    list(args: { orgId: string }): Promise<SourceControlInstallation[]>;
    get(args: { orgId: string; id: string }): Promise<SourceControlInstallation | null>;
    findByExternalId(args: { orgId: string; externalId: string }): Promise<SourceControlInstallation | null>;
    upsert(args: UpsertSourceControlInstallationInput): Promise<SourceControlInstallation>;
    delete(args: { orgId: string; id: string }): Promise<boolean>;
  };
  readonly repositories: {
    list(args: { orgId: string; installationId: string }): Promise<SourceControlRepository[]>;
    get(args: { orgId: string; id: string }): Promise<SourceControlRepository | null>;
    findByExternalId(args: { orgId: string; externalId: string }): Promise<SourceControlRepository | null>;
    findBySlug(args: { orgId: string; installationId: string; slug: string }): Promise<SourceControlRepository | null>;
    upsert(args: { orgId: string; input: UpsertSourceControlRepositoryInput }): Promise<SourceControlRepository>;
    /**
     * Migrate a repository and its dependent connections to a new installation.
     * Used when a GitHub App is reinstalled with a new installation ID on the same account.
     * Returns the repository under the new installation (either migrated or existing).
     */
    migrateInstallation(args: {
      orgId: string;
      id: string;
      newInstallationId: string;
    }): Promise<SourceControlRepository>;
  };
  readonly connections: {
    list(args: { orgId: string; factoryProjectId: string }): Promise<ProjectSourceControlConnection[]>;
    /**
     * This integration's connections to any of the projects, oldest first, each with its installation and its links
     * (oldest first, with their repositories). It takes four queries however many projects, connections or links
     * there are, plus one when a repository sits under an installation no connection uses. A connection whose
     * installation is gone, such as after the GitHub App was uninstalled, is left out,
     * so one orphaned row cannot fail the read. Only installations of `orgId` are returned, so the result stays
     * inside the organization even when a project id from another one is passed.
     */
    listWithRepositories(args: {
      orgId: string;
      factoryProjectIds: string[];
    }): Promise<ProjectConnectionWithRepositories[]>;
    get(args: { orgId: string; id: string }): Promise<ProjectSourceControlConnection | null>;
    create(args: CreateProjectSourceControlConnectionInput): Promise<ProjectSourceControlConnection>;
    delete(args: { orgId: string; id: string }): Promise<boolean>;
  };
  readonly projectRepositories: {
    list(args: { orgId: string; connectionId: string }): Promise<ProjectRepository[]>;
    listByExternalRepository(args: {
      installationExternalId: string;
      repositoryExternalId: string;
    }): Promise<ExternalRepositoryProjectTarget[]>;
    /**
     * Distinct external (installation, repository) id pairs linked to any
     * factory project. Lets sweeps scope work to configured repositories
     * without probing every repository an installation can see.
     */
    listConfiguredExternalKeys(): Promise<ConfiguredExternalRepositoryKey[]>;
    /** Every link of this integration's connections to the project, ordered by `position`. */
    listByProject(args: { orgId: string; factoryProjectId: string }): Promise<ProjectRepository[]>;
    get(args: { orgId: string; id: string }): Promise<ProjectRepository | null>;
    link(args: LinkProjectRepositoryInput): Promise<ProjectRepository>;
    update(args: { orgId: string; id: string; input: UpdateProjectRepositoryInput }): Promise<ProjectRepository | null>;
    /** Record the outcome of the last environment build for this repository. */
    setBuildStatus(args: SetProjectRepositoryBuildStatusInput): Promise<ProjectRepository | null>;
    unlink(args: { orgId: string; id: string }): Promise<boolean>;
  };
  readonly sessions: {
    /**
     * Viewer-aware listing: every org-visible session for the repository
     * (regardless of owner) plus the viewer's own private sessions.
     */
    list(args: { projectRepositoryId: string; viewerUserId: string }): Promise<SourceControlSession[]>;
    /**
     * System-level listing of every session for the repository regardless of
     * visibility. For internal flows only (session retirement, repository
     * teardown); never expose directly to a viewer.
     */
    listByProjectRepository(args: { projectRepositoryId: string }): Promise<SourceControlSession[]>;
    /**
     * Viewer-aware listing of the project's sessions reachable through this
     * integration, across all of its links. Same visibility rule as `list`.
     */
    listByProject(args: {
      orgId: string;
      factoryProjectId: string;
      viewerUserId: string;
    }): Promise<SourceControlSession[]>;
    /** Every visibility, frozen and shared: filter per viewer before any of it reaches one. */
    listSharedByProject(args: { orgId: string; factoryProjectId: string }): Promise<readonly SourceControlSession[]>;
    getBySessionId(sessionId: string): Promise<SourceControlSession | null>;
    /**
     * Sessions started as side sessions by `originSessionId`. System-level (no
     * viewer filter); callers only pass their own session id.
     */
    listByOrigin(args: { orgId: string; originSessionId: string }): Promise<SourceControlSession[]>;
    /** Overwrite the session's display title. Keyed by the controller-facing `sessionId`. */
    rename(args: { sessionId: string; title: string }): Promise<void>;
    /** Mute or unmute the side session's reports to its origin. Keyed by the controller-facing `sessionId`. */
    setOriginMuted(args: { sessionId: string; muted: boolean }): Promise<void>;
    /** Change who can see the session while `expectedUserId` still owns it. Null when it does not exist or changed owner. */
    setVisibility(args: {
      sessionId: string;
      visibility: SourceControlSessionVisibility;
      expectedUserId: string;
    }): Promise<SourceControlSession | null>;
    /** Keyed by the link (today's callers) or by the factory. */
    getForBranch(args: SessionBranchKey): Promise<SourceControlSession | null>;
    create(input: CreateSourceControlSessionInput): Promise<SourceControlSession>;
    /** Persist a trusted card starter without reassigning an existing credential grant. */
    setSandboxUser(args: { sessionId: string; userId: string | null }): Promise<SourceControlSession>;
    /**
     * Move a shared session to `toUserId` while `expectedUserId` still owns it; a private one is a `stale_owner` conflict.
     * `releaseSandbox` clears the session's VM id in the same write, so the new owner never resumes a VM built for the
     * previous one; the result reports the id it cleared.
     */
    transferOwner(args: {
      sessionId: string;
      expectedUserId: string;
      toUserId: string;
      releaseSandbox?: boolean;
    }): Promise<TransferSourceControlSessionOwnerResult>;
    /** Record the session's VM; with `expectedUserId`, only while that user still owns the session. */
    setSandbox(args: {
      id: string;
      sandboxId: string | null;
      sandboxWorkdir: string;
      sandboxCredentialMode?: 'vault' | 'token';
      expectedUserId?: string;
    }): Promise<void>;
    /**
     * Record when the session's workspace was first materialized. Write-once:
     * the guarded update only lands while the column is still NULL, so resumes
     * (Railway idle-reap, checkpoint restore, sandbox recreate) do not overwrite
     * the initial-materialize baseline that `materialize_s = materialized_at -
     * created_at` depends on.
     */
    markMaterialized(args: { id: string }): Promise<void>;
    /**
     * Record when the session's agent received its first user message.
     * Write-once: the guarded update only lands while the column is still
     * NULL, so retries and process restarts are no-ops. Keyed by the
     * controller-facing `sessionId` (not the row id) because the caller —
     * the session observer — only knows the controller resourceId.
     */
    markFirstMessage(args: { sessionId: string }): Promise<void>;
    /**
     * Record when the session's agent completed its first successful sandbox
     * exec (TTFME anchor). Same write-once contract as `markFirstMessage`:
     * guarded on the column being NULL, keyed by the controller-facing
     * `sessionId`.
     */
    markFirstMeaningfulExec(args: { sessionId: string }): Promise<void>;
    /** Removes the session and its repository rows. */
    delete(id: string): Promise<void>;
  };
  readonly sessionRepositories: {
    /** Insert, or on `(session, link)` conflict update branch, change request and push time. */
    upsert(input: UpsertSessionRepositoryInput): Promise<SourceControlSessionRepository>;
    listBySession(args: { sessionId: string }): Promise<SourceControlSessionRepository[]>;
  };
}

interface InstallationDbRow extends Record<string, unknown> {
  id: string;
  integration_id: string;
  org_id: string;
  connected_by_user_id: string;
  external_id: string;
  account_name: string | null;
  account_type: string | null;
  provider_metadata: SourceControlProviderMetadata;
  created_at: Date;
}

interface RepositoryDbRow extends Record<string, unknown> {
  id: string;
  installation_id: string;
  external_id: string;
  slug: string;
  default_branch: string;
  provider_metadata: SourceControlProviderMetadata;
  created_at: Date;
  updated_at: Date;
}

interface ConnectionDbRow extends Record<string, unknown> {
  id: string;
  factory_project_id: string;
  integration_id: string;
  installation_id: string;
  created_by_user_id: string;
  created_at: Date;
}

interface ProjectRepositoryDbRow extends Record<string, unknown> {
  id: string;
  connection_id: string;
  repository_id: string;
  branch: string | null;
  setup_command: string | null;
  teardown_command: string | null;
  position: number | null;
  in_environment: boolean | null;
  last_build_status: string | null;
  last_build_error: string | null;
  created_at: Date;
  updated_at: Date;
}

/** The environment columns on `factory_projects` the backfill reads and writes. */
interface EnvironmentProjectRow extends Record<string, unknown> {
  id: string;
  environment_backfilled_at: Date | null;
}

interface SessionDbRow extends Record<string, unknown> {
  id: string;
  session_id: string;
  project_repository_id: string;
  factory_project_id?: string | null;
  org_id: string;
  user_id: string;
  branch: string;
  title: string | null;
  visibility: string | null;
  origin_session_id?: string | null;
  origin_thread_id?: string | null;
  origin_muted_at?: Date | null;
  base_branch: string;
  sandbox_id: string | null;
  sandbox_workdir: string | null;
  sandbox_user_id?: string | null;
  sandbox_actor_set?: boolean | null;
  sandbox_credential_mode?: 'vault' | 'token' | null;
  materialized_at: Date | null;
  first_message_at: Date | null;
  first_meaningful_exec_at: Date | null;
  resources_migrated_at?: Date | null;
  visibility_checked_at?: Date | null;
  created_at: Date;
  updated_at: Date;
}

function toInstallation(row: InstallationDbRow): SourceControlInstallation {
  return {
    id: row.id,
    integrationId: row.integration_id,
    orgId: row.org_id,
    connectedByUserId: row.connected_by_user_id,
    externalId: row.external_id,
    accountName: row.account_name,
    accountType: row.account_type,
    providerMetadata: row.provider_metadata,
    createdAt: row.created_at,
  };
}

function toRepository(row: RepositoryDbRow): SourceControlRepository {
  return {
    id: row.id,
    installationId: row.installation_id,
    externalId: row.external_id,
    slug: row.slug,
    defaultBranch: row.default_branch,
    providerMetadata: row.provider_metadata,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toConnection(row: ConnectionDbRow): ProjectSourceControlConnection {
  return {
    id: row.id,
    factoryProjectId: row.factory_project_id,
    integrationId: row.integration_id,
    installationId: row.installation_id,
    createdByUserId: row.created_by_user_id,
    createdAt: row.created_at,
  };
}

function toProjectRepository(row: ProjectRepositoryDbRow): ProjectRepository {
  return {
    id: row.id,
    connectionId: row.connection_id,
    repositoryId: row.repository_id,
    branch: row.branch,
    setupCommand: row.setup_command,
    teardownCommand: row.teardown_command,
    position: row.position ?? 0,
    inEnvironment: row.in_environment ?? true,
    lastBuildStatus: toBuildStatus(row.last_build_status),
    lastBuildError: row.last_build_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toBuildStatus(value: string | null): ProjectRepositoryBuildStatus {
  return value === 'configured' || value === 'failed' ? value : 'unbuilt';
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/** Oldest first; ties (same millisecond) break on id so re-runs see one order. */
function byCreatedAt(a: ProjectRepositoryDbRow, b: ProjectRepositoryDbRow): number {
  return a.created_at.getTime() - b.created_at.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

interface SessionRepositoryDbRow extends Record<string, unknown> {
  id: string;
  session_id: string;
  project_repository_id: string;
  branch: string;
  change_request_id: string | null;
  change_request_url: string | null;
  pushed_at: Date;
  created_at: Date;
  updated_at: Date;
}

function toSessionRepository(row: SessionRepositoryDbRow): SourceControlSessionRepository {
  return {
    id: row.id,
    sessionId: row.session_id,
    projectRepositoryId: row.project_repository_id,
    branch: row.branch,
    changeRequestId: row.change_request_id,
    changeRequestUrl: row.change_request_url,
    pushedAt: row.pushed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toSession(row: SessionDbRow): SourceControlSession {
  return {
    id: row.id,
    sessionId: row.session_id,
    projectRepositoryId: row.project_repository_id,
    factoryProjectId: row.factory_project_id ?? null,
    orgId: row.org_id,
    userId: row.user_id,
    branch: row.branch,
    title: row.title,
    visibility: row.visibility === 'private' ? 'private' : 'org',
    originSessionId: row.origin_session_id ?? null,
    originThreadId: row.origin_thread_id ?? null,
    originMutedAt: row.origin_muted_at ?? null,
    baseBranch: row.base_branch,
    sandboxId: row.sandbox_id,
    sandboxWorkdir: row.sandbox_workdir,
    sandboxCredentialMode: row.sandbox_credential_mode ?? null,
    sandboxUserId: row.sandbox_actor_set ? (row.sandbox_user_id ?? null) : undefined,
    materializedAt: row.materialized_at,
    firstMessageAt: row.first_message_at,
    firstMeaningfulExecAt: row.first_meaningful_exec_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function projectRepositoryPatch(input: UpdateProjectRepositoryInput): Record<string, unknown> {
  const patch: Record<string, unknown> = { updated_at: new Date() };
  if (input.branch !== undefined) patch.branch = input.branch;
  if (input.setupCommand !== undefined) patch.setup_command = input.setupCommand;
  if (input.teardownCommand !== undefined) patch.teardown_command = input.teardownCommand;
  if (input.position !== undefined) patch.position = input.position;
  if (input.inEnvironment !== undefined) patch.in_environment = input.inEnvironment;
  return patch;
}

export class SourceControlStorage extends FactoryStorageDomain {
  readonly #linkedRepositoryListeners = new Set<(change: LinkedRepositoriesChange) => void>();
  #linkedRepositoryChangesShared = false;
  readonly projectSessions = new AnnouncedLists<SourceControlSession>();
  readonly #linkedSessions = new WeakMap<
    readonly SourceControlSession[],
    Map<string, readonly SourceControlSession[]>
  >();

  constructor() {
    super('source-control');
  }

  #linkedTo(sessions: readonly SourceControlSession[], linkIds: ReadonlySet<string>): readonly SourceControlSession[] {
    const key = [...linkIds].toSorted().join('\u0000');
    let byLinks = this.#linkedSessions.get(sessions);
    if (!byLinks) this.#linkedSessions.set(sessions, (byLinks = new Map()));
    let linked = byLinks.get(key);
    if (!linked) {
      linked = Object.freeze(
        sessions.filter(session => session.projectRepositoryId !== null && linkIds.has(session.projectRepositoryId)),
      );
      byLinks.set(key, linked);
    }
    return linked;
  }

  /**
   * Fires after a write that can change which repositories are linked to
   * projects (connections, links, installation moves and removals), so a
   * reader can keep that set in memory instead of re-reading it on a timer.
   * Registering a repository does not fire: a provider sync upserts every
   * repository of an installation, and only a link makes one of them count.
   * Returns a function that removes the listener.
   */
  onLinkedRepositoriesChanged(listener: (change: LinkedRepositoriesChange) => void): () => void {
    this.#linkedRepositoryListeners.add(listener);
    return () => this.#linkedRepositoryListeners.delete(listener);
  }

  /**
   * Whether changes made on other replicas reach this one's listeners. False
   * until a subscription to them is in place, so readers re-read the set
   * rather than keep one that may miss another replica's change.
   */
  get linkedRepositoryChangesShared(): boolean {
    return this.#linkedRepositoryChangesShared;
  }

  /** Records whether other replicas' changes can be heard, so readers know whether to keep the set. */
  setLinkedRepositoryChangesShared(shared: boolean): void {
    this.#linkedRepositoryChangesShared = shared;
  }

  /** Runs the listeners; `local: false` reports a write another replica announced. */
  linkedRepositoriesChanged(change: LinkedRepositoriesChange): void {
    for (const listener of this.#linkedRepositoryListeners) {
      try {
        listener(change);
      } catch (error) {
        console.error('[factory] linked-repositories listener failed', error instanceof Error ? error.message : error);
      }
    }
  }

  /** Sessions, across providers and organizations, the memory-resource migration has not finished. */
  async listSessionsAwaitingResourceMigration(): Promise<SourceControlSession[]> {
    return (await this.ops.findMany<SessionDbRow>(SESSIONS, { resources_migrated_at: null })).map(toSession);
  }

  /**
   * Sessions, across providers and organizations, whose visibility startup has not yet checked against
   * their memory resource. Only sessions already on their resource are returned; the rest wait for the
   * resource migration.
   */
  async listSessionsAwaitingVisibilityCheck(): Promise<SourceControlSession[]> {
    const rows = await this.ops.findMany<SessionDbRow>(SESSIONS, { visibility_checked_at: null });
    return rows.filter(row => row.resources_migrated_at).map(toSession);
  }

  /** Record that a session's visibility was checked, making it private when `makePrivate`. */
  async markVisibilityChecked(sessionId: string, { makePrivate }: { makePrivate: boolean }): Promise<void> {
    const now = new Date();
    const row = await this.ops.updateAtomic<SessionDbRow>(SESSIONS, { session_id: sessionId }, () =>
      makePrivate
        ? { visibility: 'private', visibility_checked_at: now, updated_at: now }
        : { visibility_checked_at: now },
    );
    if (row && makePrivate) this.#announceSessions([row]);
  }

  #announceSessions(rows: Iterable<Pick<SessionDbRow, 'org_id' | 'factory_project_id'>>): void {
    const scopes = new Map<string, ProjectListScope>();
    for (const row of rows) {
      if (!row.factory_project_id) continue;
      scopes.set(`${row.org_id}\u0000${row.factory_project_id}`, {
        orgId: row.org_id,
        factoryProjectId: row.factory_project_id,
      });
    }
    for (const scope of scopes.values()) this.projectSessions.announce(scope);
  }

  async #stampOnce(
    key: { id: string } | { session_id: string },
    column: 'materialized_at' | 'first_message_at' | 'first_meaningful_exec_at',
  ): Promise<void> {
    const now = new Date();
    // `IS NULL` in the filter keeps the first stamp across processes; a resume or a later message changes nothing.
    if ((await this.ops.updateMany(SESSIONS, { ...key, [column]: null }, { [column]: now, updated_at: now })) === 0) {
      return;
    }
    const row = await this.ops.findOne<SessionDbRow>(SESSIONS, key);
    if (row) this.#announceSessions([row]);
  }

  /** Record that a session's threads are on their memory resource, so later starts skip it. */
  async markResourcesMigrated(sessionId: string): Promise<void> {
    await this.ops.updateMany(SESSIONS, { session_id: sessionId }, { resources_migrated_at: new Date() });
  }

  /**
   * Whether the organization still owns a session row with this id, across providers and
   * whether or not its repository is still linked. Retiring a session deletes the row, so a
   * miss is durable evidence the session is gone; read errors propagate as "unknown".
   */
  async sessionExists({ orgId, sessionId }: { orgId: string; sessionId: string }): Promise<boolean> {
    return (await this.ops.findOne<SessionDbRow>(SESSIONS, { session_id: sessionId, org_id: orgId })) !== null;
  }

  async init(): Promise<void> {
    await this.ensureCollections(SOURCE_CONTROL_SCHEMAS);
    await this.#backfillEnvironment();
    await this.#backfillSessionFactory();
  }

  /**
   * Fill `factory_project_id` on sessions that predate the column, walking
   * link → connection. The old constraint was per link, so two links of one
   * factory may hold the same user and branch; the new per-factory index
   * would reject the second write and a throwing `init()` only leaves the
   * domain not-ready. Within such a group the oldest session wins and the
   * others keep a null factory. Idempotent, O(rows), deletes nothing.
   */
  async #backfillSessionFactory(): Promise<void> {
    let unresolved = 0;
    let collisions = 0;
    const backfilled: Array<Pick<SessionDbRow, 'org_id' | 'factory_project_id'>> = [];
    try {
      const pending = await this.ops.findMany<SessionDbRow>(SESSIONS, { factory_project_id: null });
      if (pending.length === 0) return;
      const connections = await this.ops.findMany<ConnectionDbRow>(CONNECTIONS, {});
      const links = await this.ops.findMany<ProjectRepositoryDbRow>(PROJECT_REPOSITORIES, {});
      const projectByConnectionId = new Map(connections.map(row => [row.id, row.factory_project_id]));
      const projectByLinkId = new Map(
        links.flatMap(link => {
          const projectId = projectByConnectionId.get(link.connection_id);
          return projectId ? [[link.id, projectId] as const] : [];
        }),
      );
      const keyOf = (projectId: string, row: SessionDbRow) => `${projectId}\u0000${row.user_id}\u0000${row.branch}`;
      const taken = new Set<string>();
      for (const row of await this.ops.findMany<SessionDbRow>(SESSIONS, {})) {
        if (row.factory_project_id) taken.add(keyOf(row.factory_project_id, row));
      }
      const ordered = [...pending].sort(
        (a, b) => a.created_at.getTime() - b.created_at.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      );
      for (const row of ordered) {
        const projectId = projectByLinkId.get(row.project_repository_id);
        if (!projectId) {
          unresolved += 1;
          continue;
        }
        const key = keyOf(projectId, row);
        if (taken.has(key)) {
          collisions += 1;
          continue;
        }
        try {
          await this.ops.updateMany(SESSIONS, { id: row.id }, { factory_project_id: projectId });
          backfilled.push({ org_id: row.org_id, factory_project_id: projectId });
          taken.add(key);
        } catch (error) {
          if (!(error instanceof UniqueViolationError)) throw error;
          collisions += 1;
        }
      }
    } catch (error) {
      // Rows written before the failure keep their factory; the next init() resumes from the rest.
      console.warn(`[factory] session backfill stopped early: ${error instanceof Error ? error.message : error}`);
      return;
    } finally {
      this.#announceSessions(backfilled);
    }
    if (unresolved > 0 || collisions > 0) {
      console.warn(
        `[factory] session backfill: ${unresolved} sessions have no resolvable factory, ${collisions} sessions collide on (factory, user, branch) and keep a null factory`,
      );
    }
  }

  /**
   * One-time fill of the environment columns from the rows that predate them.
   * Idempotent and non-destructive: a project is touched only while its
   * `environment_backfilled_at` is null, every other write lands only where the
   * stored value is still the column default, and nothing is deleted. Runs
   * on every start; reports what it could not resolve instead of throwing,
   * because a throwing `init()` only leaves the domain not-ready.
   */
  async #backfillEnvironment(): Promise<void> {
    // Domains initialize in parallel, so the project columns may not exist yet.
    await this.ensureCollections([FACTORY_PROJECTS_SCHEMA]);
    let missingRepositories = 0;
    const failedProjects: string[] = [];
    try {
      const projects = await this.ops.findMany<EnvironmentProjectRow>(FACTORY_PROJECTS, {
        environment_backfilled_at: null,
      });
      if (projects.length === 0) return;
      const connections = await this.ops.findMany<ConnectionDbRow>(CONNECTIONS, {});
      const links = await this.ops.findMany<ProjectRepositoryDbRow>(PROJECT_REPOSITORIES, {});
      const repositories = await this.ops.findMany<RepositoryDbRow>(REPOSITORIES, {});
      const slugByRepositoryId = new Map(repositories.map(row => [row.id, row.slug]));
      const linksByConnectionId = new Map<string, ProjectRepositoryDbRow[]>();
      for (const link of links) {
        const bucket = linksByConnectionId.get(link.connection_id) ?? [];
        bucket.push(link);
        linksByConnectionId.set(link.connection_id, bucket);
      }
      const connectionsByProjectId = new Map<string, ConnectionDbRow[]>();
      for (const connection of connections) {
        const bucket = connectionsByProjectId.get(connection.factory_project_id) ?? [];
        bucket.push(connection);
        connectionsByProjectId.set(connection.factory_project_id, bucket);
      }

      for (const project of projects) {
        try {
          const projectLinks = (connectionsByProjectId.get(project.id) ?? [])
            .flatMap(connection => linksByConnectionId.get(connection.id) ?? [])
            .sort(byCreatedAt);
          const slugOf = (link: ProjectRepositoryDbRow): string => {
            const slug = slugByRepositoryId.get(link.repository_id);
            if (slug !== undefined) return slug;
            missingRepositories += 1;
            return `missing-repository:${link.id}`;
          };

          // Positions continue after whatever the API already assigned; slugs
          // already in the environment keep their newly positioned duplicates out.
          let nextPosition = Math.max(0, ...projectLinks.map(link => link.position ?? 0));
          const seenSlugs = new Set(
            projectLinks.filter(link => (link.position ?? 0) > 0 && link.in_environment !== false).map(slugOf),
          );
          for (const link of projectLinks) {
            if ((link.position ?? 0) > 0) continue;
            nextPosition += 1;
            const slug = slugOf(link);
            const inEnvironment = link.in_environment !== false && !seenSlugs.has(slug);
            if (inEnvironment) seenSlugs.add(slug);
            await this.ops.updateMany(
              PROJECT_REPOSITORIES,
              { id: link.id },
              { position: nextPosition, in_environment: inEnvironment },
            );
          }

          await this.ops.updateMany(FACTORY_PROJECTS, { id: project.id }, { environment_backfilled_at: new Date() });
        } catch {
          failedProjects.push(project.id);
        }
      }
    } catch (error) {
      console.warn(`[factory] environment backfill did not run: ${error instanceof Error ? error.message : error}`);
      return;
    }
    if (missingRepositories > 0 || failedProjects.length > 0) {
      console.warn(
        `[factory] environment backfill: ${missingRepositories} links point at a missing repository row, ${failedProjects.length} projects could not be updated${failedProjects.length > 0 ? ` (${failedProjects.join(', ')})` : ''}`,
      );
    }
  }

  /**
   * Applies environment patches to a project's repository links through `ops`,
   * normally a transaction that also holds the project row. Validates against
   * the links as they are inside that transaction: every id must belong to the
   * project, and a reorder must list every link so no two share a position.
   * Nothing is written when validation fails.
   */
  async updateEnvironmentRepositories(
    ops: FactoryStorageOps,
    args: {
      factoryProjectId: string;
      integrationIds: string[];
      patches: Array<UpdateProjectRepositoryInput & { projectRepositoryId: string }>;
    },
  ): Promise<'updated' | 'not_found' | 'incomplete_reorder'> {
    const connections =
      args.integrationIds.length === 0
        ? []
        : await ops.findMany<ConnectionDbRow>(CONNECTIONS, {
            factory_project_id: args.factoryProjectId,
            integration_id: { in: args.integrationIds },
          });
    const links =
      connections.length === 0
        ? []
        : await ops.findMany<ProjectRepositoryDbRow>(PROJECT_REPOSITORIES, {
            connection_id: { in: connections.map(connection => connection.id) },
          });
    const linkIds = new Set(links.map(link => link.id));
    if (args.patches.some(patch => !linkIds.has(patch.projectRepositoryId))) return 'not_found';
    if (args.patches.some(patch => patch.position !== undefined) && args.patches.length !== linkIds.size) {
      return 'incomplete_reorder';
    }
    for (const { projectRepositoryId, ...input } of args.patches) {
      if (Object.keys(input).length === 0) continue;
      await ops.updateMany(PROJECT_REPOSITORIES, { id: projectRepositoryId }, projectRepositoryPatch(input));
    }
    return 'updated';
  }

  /**
   * An org's installations for one integration, oldest first, each with the
   * repositories linked to a project. Pass `lock` inside a transaction to hold
   * every installation row until it ends, so two callers moving the same
   * installations run one after the other. Rows are locked in id order.
   */
  async installationsWithLinkedRepositories(
    ops: FactoryStorageOps,
    args: { integrationId: string; orgId: string; lock?: boolean },
  ): Promise<SourceControlInstallationLinks[]> {
    const rows = await ops.findMany<InstallationDbRow>(INSTALLATIONS, {
      integration_id: args.integrationId,
      org_id: args.orgId,
    });
    const locked: InstallationDbRow[] = [];
    for (const row of [...rows].sort((a, b) => a.id.localeCompare(b.id))) {
      if (!args.lock) {
        locked.push(row);
        continue;
      }
      const current = await ops.updateAtomic<InstallationDbRow>(INSTALLATIONS, { id: row.id }, () => null);
      if (current) locked.push(current);
    }
    const result: SourceControlInstallationLinks[] = [];
    for (const row of locked.sort((a, b) => a.created_at.getTime() - b.created_at.getTime())) {
      const repositories = await ops.findMany<RepositoryDbRow>(REPOSITORIES, { installation_id: row.id });
      const linked =
        repositories.length === 0
          ? []
          : await ops.findMany<ProjectRepositoryDbRow>(PROJECT_REPOSITORIES, {
              repository_id: { in: repositories.map(repository => repository.id) },
            });
      const linkedIds = new Set(linked.map(link => link.repository_id));
      result.push({
        installation: toInstallation(row),
        linkedRepositories: repositories.filter(repository => linkedIds.has(repository.id)).map(toRepository),
      });
    }
    return result;
  }

  /**
   * Moves an org's installations onto other provider installations through
   * `ops`, normally a transaction. For each move, the first installation row
   * (or the org's existing row for `externalId`) is re-pointed in place, so
   * its repositories, project connections and links keep their ids; any other
   * row's repositories and project connections move onto it and the emptied
   * row is deleted. Nothing is written when a move would put two copies of a
   * repository, or two connections of one project, on one installation: the
   * conflicts come back instead. Linked-repository listeners are not run;
   * the caller runs them once the transaction commits.
   */
  async moveInstallations(
    ops: FactoryStorageOps,
    args: { integrationId: string; orgId: string; moves: SourceControlInstallationMove[] },
  ): Promise<{ conflicts: SourceControlInstallationMoveConflict[] }> {
    const scope = { integration_id: args.integrationId, org_id: args.orgId };
    const plans: Array<{
      move: SourceControlInstallationMove;
      target: InstallationDbRow;
      merged: InstallationDbRow[];
    }> = [];
    const conflicts: SourceControlInstallationMoveConflict[] = [];
    for (const move of args.moves) {
      const rows: InstallationDbRow[] = [];
      for (const id of move.installationIds) {
        const row = await ops.findOne<InstallationDbRow>(INSTALLATIONS, { ...scope, id });
        if (!row) throw new Error(`Source-control installation ${id} not found in organization ${args.orgId}`);
        rows.push(row);
      }
      const existing = await ops.findOne<InstallationDbRow>(INSTALLATIONS, { ...scope, external_id: move.externalId });
      const target = existing ?? rows[0];
      if (!target) continue;
      const merged = rows.filter(row => row.id !== target.id);
      plans.push({ move, target, merged });

      const repositories = new Map(
        (await ops.findMany<RepositoryDbRow>(REPOSITORIES, { installation_id: target.id })).map(row => [
          row.external_id,
          row,
        ]),
      );
      const projects = new Set(
        (await ops.findMany<ConnectionDbRow>(CONNECTIONS, { installation_id: target.id })).map(
          row => row.factory_project_id,
        ),
      );
      for (const row of merged) {
        for (const repository of await ops.findMany<RepositoryDbRow>(REPOSITORIES, { installation_id: row.id })) {
          if (repositories.has(repository.external_id)) {
            conflicts.push({ kind: 'repository', externalId: move.externalId, repositorySlug: repository.slug });
          } else {
            repositories.set(repository.external_id, repository);
          }
        }
        for (const connection of await ops.findMany<ConnectionDbRow>(CONNECTIONS, { installation_id: row.id })) {
          if (projects.has(connection.factory_project_id)) {
            conflicts.push({
              kind: 'project_connection',
              externalId: move.externalId,
              factoryProjectId: connection.factory_project_id,
            });
          } else {
            projects.add(connection.factory_project_id);
          }
        }
      }
    }
    if (conflicts.length > 0) return { conflicts };

    for (const { move, target, merged } of plans) {
      await ops.updateMany(
        INSTALLATIONS,
        { id: target.id },
        {
          external_id: move.externalId,
          ...(move.accountName !== undefined ? { account_name: move.accountName } : {}),
          ...(move.accountType !== undefined ? { account_type: move.accountType } : {}),
        },
      );
      for (const row of merged) {
        await ops.updateMany(REPOSITORIES, { installation_id: row.id }, { installation_id: target.id });
        await ops.updateMany(CONNECTIONS, { installation_id: row.id }, { installation_id: target.id });
        await ops.deleteMany(INSTALLATIONS, { id: row.id });
      }
    }
    return { conflicts: [] };
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.ops.deleteMany(SESSION_REPOSITORIES, {});
    await this.ops.deleteMany(SESSIONS, {});
    await this.ops.deleteMany(PROJECT_REPOSITORIES, {});
    await this.ops.deleteMany(CONNECTIONS, {});
    await this.ops.deleteMany(REPOSITORIES, {});
    await this.ops.deleteMany(INSTALLATIONS, {});
  }

  forIntegration(integrationId: string): SourceControlStorageHandle {
    if (!integrationId.trim()) throw new Error('[SourceControlStorage] integrationId must not be empty.');
    const db = (): FactoryStorageOps => this.ops;
    const linkedRepositoriesChanged = (): void => this.linkedRepositoriesChanged({ integrationId, local: true });

    const getInstallation = async (args: { orgId: string; id: string }): Promise<SourceControlInstallation | null> => {
      const row = await db().findOne<InstallationDbRow>(INSTALLATIONS, {
        id: args.id,
        integration_id: integrationId,
        org_id: args.orgId,
      });
      return row ? toInstallation(row) : null;
    };

    const requireInstallation = async (args: { orgId: string; id: string }): Promise<SourceControlInstallation> => {
      const installation = await getInstallation(args);
      if (!installation)
        throw new Error('Source-control installation not found for this organization and integration.');
      return installation;
    };

    const getRepository = async (args: { orgId: string; id: string }): Promise<SourceControlRepository | null> => {
      const row = await db().findOne<RepositoryDbRow>(REPOSITORIES, { id: args.id });
      if (!row || !(await getInstallation({ orgId: args.orgId, id: row.installation_id }))) return null;
      return toRepository(row);
    };

    const requireRepository = async (args: { orgId: string; id: string }): Promise<SourceControlRepository> => {
      const repository = await getRepository(args);
      if (!repository) throw new Error('Source-control repository not found for this organization and integration.');
      return repository;
    };

    const getConnection = async (args: {
      orgId: string;
      id: string;
    }): Promise<ProjectSourceControlConnection | null> => {
      const row = await db().findOne<ConnectionDbRow>(CONNECTIONS, { id: args.id, integration_id: integrationId });
      if (!row) return null;
      const project = await db().findOne<Record<string, unknown>>(FACTORY_PROJECTS, {
        id: row.factory_project_id,
        org_id: args.orgId,
      });
      if (!project || !(await getInstallation({ orgId: args.orgId, id: row.installation_id }))) return null;
      return toConnection(row);
    };

    const linkedProjectSessions = async ({
      orgId,
      factoryProjectId,
    }: {
      orgId: string;
      factoryProjectId: string;
    }): Promise<readonly SourceControlSession[]> => {
      const connections = await db().findMany<ConnectionDbRow>(CONNECTIONS, {
        factory_project_id: factoryProjectId,
        integration_id: integrationId,
      });
      const linkIds = new Set<string>();
      for (const connection of connections) {
        for (const link of await db().findMany<ProjectRepositoryDbRow>(PROJECT_REPOSITORIES, {
          connection_id: connection.id,
        })) {
          linkIds.add(link.id);
        }
      }
      const where = { factory_project_id: factoryProjectId, org_id: orgId };
      const sessions = await this.projectSessions.read({ orgId, factoryProjectId }, async () =>
        (await db().findMany<SessionDbRow>(SESSIONS, where)).map(toSession),
      );
      return this.#linkedTo(sessions, linkIds);
    };

    const requireConnection = async (args: { orgId: string; id: string }): Promise<ProjectSourceControlConnection> => {
      const connection = await getConnection(args);
      if (!connection) throw new SourceControlConnectionNotFoundError();
      return connection;
    };

    const getProjectRepository = async (args: { orgId: string; id: string }): Promise<ProjectRepository | null> => {
      const row = await db().findOne<ProjectRepositoryDbRow>(PROJECT_REPOSITORIES, { id: args.id });
      if (!row || !(await getConnection({ orgId: args.orgId, id: row.connection_id }))) return null;
      return toProjectRepository(row);
    };

    const getProjectRepositoryById = async (id: string): Promise<ProjectRepository | null> => {
      const row = await db().findOne<ProjectRepositoryDbRow>(PROJECT_REPOSITORIES, { id });
      if (!row) return null;
      const connection = await db().findOne<ConnectionDbRow>(CONNECTIONS, {
        id: row.connection_id,
        integration_id: integrationId,
      });
      return connection ? toProjectRepository(row) : null;
    };

    const requireProjectRepositoryById = async (id: string): Promise<ProjectRepository> => {
      const projectRepository = await getProjectRepositoryById(id);
      if (!projectRepository) throw new Error('Project repository not found for this integration.');
      return projectRepository;
    };

    return {
      integrationId,
      onLinkedRepositoriesChanged: listener =>
        this.onLinkedRepositoriesChanged(change => {
          if (change.integrationId === integrationId) listener();
        }),
      linkedRepositoryChangesShared: () => this.linkedRepositoryChangesShared,
      installations: {
        list: async ({ orgId }) =>
          (
            await db().findMany<InstallationDbRow>(INSTALLATIONS, {
              integration_id: integrationId,
              org_id: orgId,
            })
          ).map(toInstallation),
        get: getInstallation,
        findByExternalId: async ({ orgId, externalId }) => {
          const row = await db().findOne<InstallationDbRow>(INSTALLATIONS, {
            integration_id: integrationId,
            org_id: orgId,
            external_id: externalId,
          });
          return row ? toInstallation(row) : null;
        },
        upsert: async input => {
          const row = await db().upsertOne<InstallationDbRow>(
            INSTALLATIONS,
            ['integration_id', 'org_id', 'external_id'],
            {
              integration_id: integrationId,
              org_id: input.orgId,
              connected_by_user_id: input.connectedByUserId,
              external_id: input.externalId,
              account_name: input.accountName ?? null,
              account_type: input.accountType ?? null,
              provider_metadata: input.providerMetadata ?? {},
              created_at: new Date(),
            },
          );
          return toInstallation(row);
        },
        delete: async ({ orgId, id }) => {
          const installation = await getInstallation({ orgId, id });
          if (!installation) return false;
          await db().deleteMany(INSTALLATIONS, { id, integration_id: integrationId, org_id: orgId });
          linkedRepositoriesChanged();
          return true;
        },
      },
      repositories: {
        list: async ({ orgId, installationId }) => {
          await requireInstallation({ orgId, id: installationId });
          return (await db().findMany<RepositoryDbRow>(REPOSITORIES, { installation_id: installationId })).map(
            toRepository,
          );
        },
        get: getRepository,
        findByExternalId: async ({ orgId, externalId }) => {
          const rows = await db().findMany<RepositoryDbRow>(REPOSITORIES, { external_id: externalId });
          for (const row of rows) {
            if (await getInstallation({ orgId, id: row.installation_id })) return toRepository(row);
          }
          return null;
        },
        findBySlug: async ({ orgId, installationId, slug }) => {
          await requireInstallation({ orgId, id: installationId });
          const row = await db().findOne<RepositoryDbRow>(REPOSITORIES, { installation_id: installationId, slug });
          return row ? toRepository(row) : null;
        },
        upsert: async ({ orgId, input }) => {
          await requireInstallation({ orgId, id: input.installationId });
          const now = new Date();
          const row = await db().upsertOne<RepositoryDbRow>(REPOSITORIES, ['installation_id', 'external_id'], {
            installation_id: input.installationId,
            external_id: input.externalId,
            slug: input.slug,
            default_branch: input.defaultBranch,
            provider_metadata: input.providerMetadata ?? {},
            created_at: now,
            updated_at: now,
          });
          return toRepository(row);
        },
        migrateInstallation: async ({ orgId, id, newInstallationId }) => {
          const existing = await getRepository({ orgId, id });
          if (!existing) {
            throw new Error(`Repository ${id} not found in organization ${orgId}`);
          }
          await requireInstallation({ orgId, id: newInstallationId });
          try {
            await db().updateMany(REPOSITORIES, { id }, { installation_id: newInstallationId, updated_at: new Date() });
            // Migrate dependent connections to the new installation
            await db().updateMany(
              CONNECTIONS,
              { installation_id: existing.installationId },
              { installation_id: newInstallationId },
            );
            linkedRepositoriesChanged();
            // Return the updated repository
            const updated = await getRepository({ orgId, id });
            if (!updated) throw new Error('Repository disappeared after update');
            return updated;
          } catch (error) {
            // Unique constraint violation: repository already exists under the new installation
            if (!(error instanceof UniqueViolationError)) throw error;
            // Find and return the existing repository under the new installation
            const conflictRow = await db().findOne<RepositoryDbRow>(REPOSITORIES, {
              installation_id: newInstallationId,
              external_id: existing.externalId,
            });
            if (!conflictRow) throw error; // Should never happen if we got a unique violation
            return toRepository(conflictRow);
          }
        },
      },
      connections: {
        list: async ({ orgId, factoryProjectId }) => {
          const project = await db().findOne<Record<string, unknown>>(FACTORY_PROJECTS, {
            id: factoryProjectId,
            org_id: orgId,
          });
          if (!project) return [];
          return (
            await db().findMany<ConnectionDbRow>(CONNECTIONS, {
              factory_project_id: factoryProjectId,
              integration_id: integrationId,
            })
          ).map(toConnection);
        },
        listWithRepositories: async ({ orgId, factoryProjectIds }) => {
          if (factoryProjectIds.length === 0) return [];
          const oldestFirst: CollectionListOptions = {
            orderBy: [
              ['created_at', 'asc'],
              ['id', 'asc'],
            ],
          };
          const orgInstallations = async (ids: string[]) =>
            ids.length === 0
              ? []
              : (
                  await db().findMany<InstallationDbRow>(INSTALLATIONS, {
                    id: { in: ids },
                    integration_id: integrationId,
                    org_id: orgId,
                  })
                ).map(toInstallation);

          const connectionRows = await db().findMany<ConnectionDbRow>(
            CONNECTIONS,
            { factory_project_id: { in: unique(factoryProjectIds) }, integration_id: integrationId },
            oldestFirst,
          );
          if (connectionRows.length === 0) return [];
          const [installationList, linkRows] = await Promise.all([
            orgInstallations(unique(connectionRows.map(row => row.installation_id))),
            db().findMany<ProjectRepositoryDbRow>(
              PROJECT_REPOSITORIES,
              { connection_id: { in: connectionRows.map(row => row.id) } },
              oldestFirst,
            ),
          ]);
          const installations = new Map(installationList.map(installation => [installation.id, installation]));
          const repositoryRows =
            linkRows.length === 0
              ? []
              : await db().findMany<RepositoryDbRow>(REPOSITORIES, {
                  id: { in: unique(linkRows.map(row => row.repository_id)) },
                });
          // Like `getRepository`, a repository only counts when its installation is in the organization. That is
          // nearly always the connection's own installation, already loaded; look up any other.
          const orgInstallationIds = new Set(installations.keys());
          const otherInstallations = await orgInstallations(
            unique(repositoryRows.map(row => row.installation_id)).filter(id => !orgInstallationIds.has(id)),
          );
          for (const installation of otherInstallations) orgInstallationIds.add(installation.id);
          const repositories = new Map(
            repositoryRows
              .filter(row => orgInstallationIds.has(row.installation_id))
              .map(row => [row.id, toRepository(row)]),
          );
          const linksByConnection = new Map<string, ProjectRepositoryDbRow[]>();
          for (const row of linkRows) {
            const links = linksByConnection.get(row.connection_id) ?? [];
            links.push(row);
            linksByConnection.set(row.connection_id, links);
          }

          return connectionRows.flatMap(row => {
            const installation = installations.get(row.installation_id);
            if (!installation) return [];
            return [
              {
                ...toConnection(row),
                installation,
                repositories: (linksByConnection.get(row.id) ?? []).map(link => ({
                  ...toProjectRepository(link),
                  repository: repositories.get(link.repository_id) ?? null,
                })),
              },
            ];
          });
        },
        get: getConnection,
        create: async input => {
          const project = await db().findOne<Record<string, unknown>>(FACTORY_PROJECTS, {
            id: input.factoryProjectId,
            org_id: input.orgId,
          });
          if (!project) throw new Error('Factory project not found for this organization.');
          await requireInstallation({ orgId: input.orgId, id: input.installationId });
          try {
            const row = await db().insertOne<ConnectionDbRow>(CONNECTIONS, {
              factory_project_id: input.factoryProjectId,
              integration_id: integrationId,
              installation_id: input.installationId,
              created_by_user_id: input.createdByUserId,
              created_at: new Date(),
            });
            linkedRepositoriesChanged();
            return toConnection(row);
          } catch (error) {
            if (!(error instanceof UniqueViolationError)) throw error;
            const row = await db().findOne<ConnectionDbRow>(CONNECTIONS, {
              factory_project_id: input.factoryProjectId,
              integration_id: integrationId,
              installation_id: input.installationId,
            });
            if (!row) throw error;
            return toConnection(row);
          }
        },
        delete: async ({ orgId, id }) => {
          const connection = await getConnection({ orgId, id });
          if (!connection) return false;
          const projectRepositories = await db().findMany<ProjectRepositoryDbRow>(PROJECT_REPOSITORIES, {
            connection_id: id,
          });
          const deleted: SessionDbRow[] = [];
          // Same cleanup as `projectRepositories.unlink`, for every link of the connection.
          for (const projectRepository of projectRepositories) {
            const sessions = await db().findMany<SessionDbRow>(SESSIONS, {
              project_repository_id: projectRepository.id,
            });
            for (const session of sessions) {
              await db().deleteMany(SESSION_REPOSITORIES, { session_id: session.session_id });
            }
            await db().deleteMany(SESSION_REPOSITORIES, { project_repository_id: projectRepository.id });
            await db().deleteMany(SESSIONS, { project_repository_id: projectRepository.id });
            deleted.push(...sessions);
          }
          await db().deleteMany(PROJECT_REPOSITORIES, { connection_id: id });
          await db().deleteMany(CONNECTIONS, { id, integration_id: integrationId });
          this.#announceSessions(deleted);
          linkedRepositoriesChanged();
          return true;
        },
      },
      projectRepositories: {
        list: async ({ orgId, connectionId }) => {
          await requireConnection({ orgId, id: connectionId });
          return (
            await db().findMany<ProjectRepositoryDbRow>(PROJECT_REPOSITORIES, { connection_id: connectionId })
          ).map(toProjectRepository);
        },
        listConfiguredExternalKeys: async () => {
          const keys = new Map<string, ConfiguredExternalRepositoryKey>();
          const connections = await db().findMany<ConnectionDbRow>(CONNECTIONS, { integration_id: integrationId });
          for (const connection of connections) {
            const installation = await db().findOne<InstallationDbRow>(INSTALLATIONS, {
              id: connection.installation_id,
              integration_id: integrationId,
            });
            if (!installation) continue;
            const links = await db().findMany<ProjectRepositoryDbRow>(PROJECT_REPOSITORIES, {
              connection_id: connection.id,
            });
            for (const link of links) {
              const repository = await db().findOne<RepositoryDbRow>(REPOSITORIES, { id: link.repository_id });
              if (!repository) continue;
              keys.set(`${installation.external_id}\u0000${repository.external_id}`, {
                installationExternalId: installation.external_id,
                repositoryExternalId: repository.external_id,
              });
            }
          }
          return [...keys.values()];
        },
        listByExternalRepository: async ({ installationExternalId, repositoryExternalId }) => {
          const targets: ExternalRepositoryProjectTarget[] = [];
          const installations = await db().findMany<InstallationDbRow>(INSTALLATIONS, {
            integration_id: integrationId,
            external_id: installationExternalId,
          });
          for (const installation of installations) {
            const repository = await db().findOne<RepositoryDbRow>(REPOSITORIES, {
              installation_id: installation.id,
              external_id: repositoryExternalId,
            });
            if (!repository) continue;
            const links = await db().findMany<ProjectRepositoryDbRow>(PROJECT_REPOSITORIES, {
              repository_id: repository.id,
            });
            for (const link of links) {
              const connection = await db().findOne<ConnectionDbRow>(CONNECTIONS, {
                id: link.connection_id,
                integration_id: integrationId,
                installation_id: installation.id,
              });
              if (!connection) continue;
              const project = await db().findOne<Record<string, unknown>>(FACTORY_PROJECTS, {
                id: connection.factory_project_id,
                org_id: installation.org_id,
              });
              if (!project) continue;
              targets.push({
                orgId: installation.org_id,
                factoryProjectId: connection.factory_project_id,
                projectRepository: toProjectRepository(link),
              });
            }
          }
          return targets;
        },
        listByProject: async ({ orgId, factoryProjectId }) => {
          const project = await db().findOne<Record<string, unknown>>(FACTORY_PROJECTS, {
            id: factoryProjectId,
            org_id: orgId,
          });
          if (!project) return [];
          const connections = await db().findMany<ConnectionDbRow>(CONNECTIONS, {
            factory_project_id: factoryProjectId,
            integration_id: integrationId,
          });
          if (connections.length === 0) return [];
          const rows = await db().findMany<ProjectRepositoryDbRow>(
            PROJECT_REPOSITORIES,
            { connection_id: { in: connections.map(connection => connection.id) } },
            {
              orderBy: [
                ['position', 'asc'],
                ['created_at', 'asc'],
              ],
            },
          );
          return rows.map(toProjectRepository);
        },
        get: getProjectRepository,
        link: async input => {
          const connection = await requireConnection({ orgId: input.orgId, id: input.connectionId });
          const repository = await requireRepository({ orgId: input.orgId, id: input.repositoryId });
          if (repository.installationId !== connection.installationId) {
            throw new Error('Repository does not belong to the connection installation.');
          }
          // Order and dedupe span every connection of the project, whatever the integration.
          const siblingConnections = await db().findMany<ConnectionDbRow>(CONNECTIONS, {
            factory_project_id: connection.factoryProjectId,
          });
          const siblings = await db().findMany<ProjectRepositoryDbRow>(PROJECT_REPOSITORIES, {
            connection_id: { in: siblingConnections.map(sibling => sibling.id) },
          });
          const position = 1 + Math.max(0, ...siblings.map(sibling => sibling.position ?? 0));
          let inEnvironment = true;
          for (const sibling of siblings) {
            if (sibling.in_environment === false) continue;
            const siblingRepository = await db().findOne<RepositoryDbRow>(REPOSITORIES, { id: sibling.repository_id });
            if (siblingRepository?.slug === repository.slug) {
              inEnvironment = false;
              break;
            }
          }
          const now = new Date();
          try {
            const row = await db().insertOne<ProjectRepositoryDbRow>(PROJECT_REPOSITORIES, {
              connection_id: input.connectionId,
              repository_id: input.repositoryId,
              branch: input.branch ?? null,
              setup_command: input.setupCommand ?? null,
              teardown_command: input.teardownCommand ?? null,
              position,
              in_environment: inEnvironment,
              last_build_status: 'unbuilt',
              last_build_error: null,
              created_at: now,
              updated_at: now,
            });
            linkedRepositoriesChanged();
            return toProjectRepository(row);
          } catch (error) {
            // Match the in-memory handle: return the existing row unchanged on
            // a unique-constraint race.
            if (!(error instanceof UniqueViolationError)) throw error;
            const row = await db().findOne<ProjectRepositoryDbRow>(PROJECT_REPOSITORIES, {
              connection_id: input.connectionId,
              repository_id: input.repositoryId,
            });
            if (!row) throw error;
            return toProjectRepository(row);
          }
        },
        update: async ({ orgId, id, input }) => {
          const existing = await getProjectRepository({ orgId, id });
          if (!existing) return null;
          await db().updateMany(PROJECT_REPOSITORIES, { id }, projectRepositoryPatch(input));
          return getProjectRepository({ orgId, id });
        },
        setBuildStatus: async ({ orgId, id, status, error }) => {
          const existing = await getProjectRepository({ orgId, id });
          if (!existing) return null;
          await db().updateMany(
            PROJECT_REPOSITORIES,
            { id },
            {
              last_build_status: status,
              last_build_error: error ?? null,
              updated_at: new Date(),
            },
          );
          return getProjectRepository({ orgId, id });
        },
        unlink: async ({ orgId, id }) => {
          const existing = await getProjectRepository({ orgId, id });
          if (!existing) return false;
          const sessions = await db().findMany<SessionDbRow>(SESSIONS, { project_repository_id: id });
          for (const session of sessions) {
            await db().deleteMany(SESSION_REPOSITORIES, { session_id: session.session_id });
          }
          await db().deleteMany(SESSION_REPOSITORIES, { project_repository_id: id });
          await db().deleteMany(SESSIONS, { project_repository_id: id });
          await db().deleteMany(PROJECT_REPOSITORIES, { id });
          this.#announceSessions(sessions);
          linkedRepositoriesChanged();
          return true;
        },
      },
      sessions: {
        list: async ({ projectRepositoryId, viewerUserId }) => {
          if (!(await getProjectRepositoryById(projectRepositoryId))) return [];
          const rows = await db().findMany<SessionDbRow>(SESSIONS, {
            project_repository_id: projectRepositoryId,
          });
          // Org-visible sessions (NULL counts as org) plus the viewer's own.
          return rows.filter(row => row.visibility !== 'private' || row.user_id === viewerUserId).map(toSession);
        },
        listByProjectRepository: async ({ projectRepositoryId }) => {
          if (!(await getProjectRepositoryById(projectRepositoryId))) return [];
          return (
            await db().findMany<SessionDbRow>(SESSIONS, {
              project_repository_id: projectRepositoryId,
            })
          ).map(toSession);
        },
        listSharedByProject: linkedProjectSessions,
        listByProject: async ({ viewerUserId, ...project }) =>
          (await linkedProjectSessions(project)).filter(session => isSeenBy(session, viewerUserId)),
        getBySessionId: async sessionId => {
          const row = await db().findOne<SessionDbRow>(SESSIONS, { session_id: sessionId });
          return row && (await getProjectRepositoryById(row.project_repository_id)) ? toSession(row) : null;
        },
        listByOrigin: async ({ orgId, originSessionId }) => {
          const rows = await db().findMany<SessionDbRow>(SESSIONS, {
            org_id: orgId,
            origin_session_id: originSessionId,
          });
          const linked = await Promise.all(rows.map(row => getProjectRepositoryById(row.project_repository_id)));
          return rows.filter((_, index) => linked[index]).map(toSession);
        },
        rename: async ({ sessionId, title }) => {
          const row = await db().updateAtomic<SessionDbRow>(SESSIONS, { session_id: sessionId }, () => ({
            title,
            updated_at: new Date(),
          }));
          if (row) this.#announceSessions([row]);
        },
        setOriginMuted: async ({ sessionId, muted }) => {
          const row = await db().updateAtomic<SessionDbRow>(SESSIONS, { session_id: sessionId }, () => ({
            origin_muted_at: muted ? new Date() : null,
            updated_at: new Date(),
          }));
          if (row) this.#announceSessions([row]);
        },
        setVisibility: async ({ sessionId, visibility, expectedUserId }) => {
          const row = await db().updateAtomic<SessionDbRow>(
            SESSIONS,
            { session_id: sessionId, user_id: expectedUserId },
            () => ({ visibility, updated_at: new Date() }),
          );
          if (row) this.#announceSessions([row]);
          return row ? toSession(row) : null;
        },
        getForBranch: async args => {
          if ('factoryProjectId' in args) {
            const row = await db().findOne<SessionDbRow>(SESSIONS, {
              factory_project_id: args.factoryProjectId,
              user_id: args.userId,
              branch: args.branch,
            });
            // Same integration scoping as `getBySessionId`: the tables are shared across providers.
            return row && (await getProjectRepositoryById(row.project_repository_id)) ? toSession(row) : null;
          }
          if (!(await getProjectRepositoryById(args.projectRepositoryId))) return null;
          const row = await db().findOne<SessionDbRow>(SESSIONS, {
            project_repository_id: args.projectRepositoryId,
            user_id: args.userId,
            branch: args.branch,
          });
          return row ? toSession(row) : null;
        },
        create: async input => {
          const link = await requireProjectRepositoryById(input.projectRepositoryId);
          const connection = await getConnection({ orgId: input.orgId, id: link.connectionId });
          if (!connection) throw new Error('Project repository not found for this integration.');
          if (input.factoryProjectId !== undefined && input.factoryProjectId !== connection.factoryProjectId) {
            throw new Error('Session factory does not match the repository link.');
          }
          const factoryProjectId = connection.factoryProjectId;
          const reuse = (row: SessionDbRow) => {
            if (row.factory_project_id !== factoryProjectId) throw new SessionOwnershipMismatchError(row.session_id);
            return toSession(row);
          };
          // Reuse is still keyed by the link, as before this column existed. A
          // branch the same user already holds on another link of the factory
          // is reported as a branch conflict if the insert hits the unique index.
          const findExisting = async () =>
            db().findOne<SessionDbRow>(SESSIONS, {
              project_repository_id: input.projectRepositoryId,
              user_id: input.userId,
              branch: input.branch,
            });
          const existing = await findExisting();
          if (existing) return reuse(existing);
          const now = new Date();
          try {
            const row = await db().insertOne<SessionDbRow>(SESSIONS, {
              session_id: input.sessionId,
              project_repository_id: input.projectRepositoryId,
              factory_project_id: factoryProjectId,
              org_id: input.orgId,
              user_id: input.userId,
              branch: input.branch,
              title: input.title ?? null,
              visibility: input.visibility ?? 'org',
              origin_session_id: input.origin?.sessionId ?? null,
              origin_thread_id: input.origin?.threadId ?? null,
              origin_muted_at: null,
              base_branch: input.baseBranch,
              sandbox_id: null,
              sandbox_workdir: null,
              materialized_at: null,
              first_message_at: null,
              // New sessions start on their memory resource.
              resources_migrated_at: now,
              visibility_checked_at: now,
              created_at: now,
              updated_at: now,
            });
            this.#announceSessions([row]);
            return toSession(row);
          } catch (error) {
            if (!(error instanceof UniqueViolationError)) throw error;
            const row = await findExisting();
            if (row) return reuse(row);
            // Not this link's row: the same user holds the branch on another link
            // of the factory, which only the factory-wide index can see.
            const held = await db().findOne<SessionDbRow>(SESSIONS, {
              factory_project_id: factoryProjectId,
              user_id: input.userId,
              branch: input.branch,
            });
            if (held) throw new SessionBranchHeldError(input.branch, held.session_id);
            throw error;
          }
        },
        transferOwner: async ({ sessionId, expectedUserId, toUserId, releaseSandbox }) => {
          let refusedPrivate = false;
          let moved = false;
          let releasedSandboxId: string | null = null;
          try {
            const updated = await db().updateAtomic<SessionDbRow>(
              SESSIONS,
              { session_id: sessionId, user_id: expectedUserId },
              current => {
                // Shared is "not private", as in toSession: rows from before visibility existed hold NULL.
                if (current.visibility === 'private') {
                  refusedPrivate = true;
                  return null;
                }
                if (current.user_id === toUserId) return null;
                moved = true;
                if (!releaseSandbox) return { user_id: toUserId, updated_at: new Date() };
                releasedSandboxId = current.sandbox_id;
                return {
                  user_id: toUserId,
                  sandbox_id: null,
                  sandbox_workdir: '',
                  sandbox_credential_mode: null,
                  updated_at: new Date(),
                };
              },
            );
            if (updated) {
              if (moved) this.#announceSessions([updated]);
              if (refusedPrivate) return { status: 'conflict', reason: 'stale_owner', session: toSession(updated) };
              return {
                status: 'updated',
                session: toSession(updated),
                ...(releaseSandbox ? { releasedSandboxId } : {}),
              };
            }
          } catch (error) {
            if (!(error instanceof UniqueViolationError)) throw error;
            const session = await db().findOne<SessionDbRow>(SESSIONS, { session_id: sessionId });
            return { status: 'conflict', reason: 'branch_owned', session: session ? toSession(session) : null };
          }
          const session = await db().findOne<SessionDbRow>(SESSIONS, { session_id: sessionId });
          return { status: 'conflict', reason: 'stale_owner', session: session ? toSession(session) : null };
        },
        setSandboxUser: async ({ sessionId, userId }) => {
          const row = await db().updateAtomic<SessionDbRow>(SESSIONS, { session_id: sessionId }, current => {
            if (current.sandbox_actor_set && (current.sandbox_user_id ?? null) === userId) return null;
            if (current.sandbox_user_id || current.sandbox_id || current.materialized_at) {
              throw new Error(`Factory session ${sessionId} cannot change its sandbox credential actor`);
            }
            return { sandbox_user_id: userId, sandbox_actor_set: true, updated_at: new Date() };
          });
          if (!row) throw new Error(`Factory session ${sessionId} not found`);
          return toSession(row);
        },
        setSandbox: async ({ id, sandboxId, sandboxWorkdir, sandboxCredentialMode, expectedUserId }) => {
          let written = false;
          const row = await db().updateAtomic<SessionDbRow>(SESSIONS, { id }, current => {
            if (expectedUserId !== undefined && current.user_id !== expectedUserId) return null;
            written = true;
            return {
              sandbox_id: sandboxId,
              sandbox_workdir: sandboxWorkdir,
              sandbox_credential_mode: sandboxId
                ? (sandboxCredentialMode ?? (current.sandbox_id === sandboxId ? current.sandbox_credential_mode : null))
                : null,
              updated_at: new Date(),
            };
          });
          if (row && written) this.#announceSessions([row]);
        },
        markMaterialized: ({ id }) => this.#stampOnce({ id }, 'materialized_at'),
        markFirstMessage: ({ sessionId }) => this.#stampOnce({ session_id: sessionId }, 'first_message_at'),
        markFirstMeaningfulExec: ({ sessionId }) =>
          this.#stampOnce({ session_id: sessionId }, 'first_meaningful_exec_at'),
        delete: async id => {
          const row = await db().findOne<SessionDbRow>(SESSIONS, { id });
          if (!row) return;
          await db().deleteMany(SESSION_REPOSITORIES, { session_id: row.session_id });
          if ((await db().deleteMany(SESSIONS, { id })) > 0) this.#announceSessions([row]);
        },
      },
      sessionRepositories: {
        upsert: async input => {
          const key = { session_id: input.sessionId, project_repository_id: input.projectRepositoryId };
          const now = new Date();
          const changes: Partial<SessionRepositoryDbRow> = { updated_at: now };
          if (input.branch !== undefined) {
            changes.branch = input.branch;
            changes.pushed_at = input.pushedAt ?? now;
          } else if (input.pushedAt) {
            changes.pushed_at = input.pushedAt;
          }
          if (input.changeRequestId !== undefined) changes.change_request_id = input.changeRequestId;
          if (input.changeRequestUrl !== undefined) changes.change_request_url = input.changeRequestUrl;
          const update = async () => {
            await db().updateMany(SESSION_REPOSITORIES, key, changes);
            const row = await db().findOne<SessionRepositoryDbRow>(SESSION_REPOSITORIES, key);
            if (!row) throw new Error('Session repository row vanished during upsert.');
            return toSessionRepository(row);
          };
          if (await db().findOne<SessionRepositoryDbRow>(SESSION_REPOSITORIES, key)) return update();
          const branch = input.branch ?? input.fallbackBranch;
          if (!branch) throw new Error('A session repository row needs a branch when it is first recorded.');
          try {
            return toSessionRepository(
              await db().insertOne<SessionRepositoryDbRow>(SESSION_REPOSITORIES, {
                ...key,
                branch,
                change_request_id: input.changeRequestId ?? null,
                change_request_url: input.changeRequestUrl ?? null,
                pushed_at: input.pushedAt ?? now,
                updated_at: now,
                created_at: now,
              }),
            );
          } catch (error) {
            if (!(error instanceof UniqueViolationError)) throw error;
            return update();
          }
        },
        listBySession: async ({ sessionId }) =>
          (
            await db().findMany<SessionRepositoryDbRow>(
              SESSION_REPOSITORIES,
              { session_id: sessionId },
              {
                orderBy: [['created_at', 'asc']],
              },
            )
          ).map(toSessionRepository),
      },
    };
  }
}
