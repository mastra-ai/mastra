import { UniqueViolationError } from '@mastra/core/storage';

import type {
  ConfiguredExternalRepositoryKey,
  CreateProjectSourceControlConnectionInput,
  CreateSourceControlSessionInput,
  ExternalRepositoryProjectTarget,
  LinkProjectRepositoryInput,
  ProjectConnectionWithRepositories,
  ProjectRepository,
  ProjectSourceControlConnection,
  SessionBranchKey,
  SetProjectRepositoryBuildStatusInput,
  SourceControlInstallation,
  SourceControlProviderMetadata,
  SourceControlRepository,
  SourceControlSession,
  SourceControlSessionVisibility,
  SourceControlSessionRepository,
  SourceControlStorageHandle,
  UpdateProjectRepositoryInput,
  UpsertSessionRepositoryInput,
  UpsertSourceControlInstallationInput,
  UpsertSourceControlRepositoryInput,
} from './base.js';
import { isSeenBy } from './base.js';

/** In-memory provider-scoped source-control handle for route tests. */
export class SourceControlStorageInMemory implements SourceControlStorageHandle {
  readonly integrationId: string;
  installationsRows: SourceControlInstallation[] = [];
  repositoriesRows: SourceControlRepository[] = [];
  connectionsRows: ProjectSourceControlConnection[] = [];
  projectRepositoriesRows: ProjectRepository[] = [];
  sessionsRows: SourceControlSession[] = [];
  sessionRepositoriesRows: SourceControlSessionRepository[] = [];

  readonly #linkedRepositoryListeners = new Set<() => void>();

  constructor(integrationId = 'github') {
    this.integrationId = integrationId;
  }

  onLinkedRepositoriesChanged(listener: () => void): () => void {
    this.#linkedRepositoryListeners.add(listener);
    return () => this.#linkedRepositoryListeners.delete(listener);
  }

  linkedRepositoryChangesShared(): boolean {
    return true;
  }

  #linkedRepositoriesChanged(): void {
    for (const listener of this.#linkedRepositoryListeners) listener();
  }

  #linkedProjectSessions(orgId: string, factoryProjectId: string): SourceControlSession[] {
    const connectionIds = new Set(
      this.connectionsRows.filter(row => row.factoryProjectId === factoryProjectId).map(row => row.id),
    );
    const linkIds = new Set(
      this.projectRepositoriesRows.filter(row => connectionIds.has(row.connectionId)).map(row => row.id),
    );
    return this.sessionsRows.filter(
      row =>
        row.factoryProjectId === factoryProjectId &&
        row.orgId === orgId &&
        row.projectRepositoryId !== null &&
        linkIds.has(row.projectRepositoryId),
    );
  }

  readonly installations = {
    list: async ({ orgId }: { orgId: string }): Promise<SourceControlInstallation[]> =>
      this.installationsRows.filter(row => row.orgId === orgId),
    get: async ({ orgId, id }: { orgId: string; id: string }): Promise<SourceControlInstallation | null> =>
      this.installationsRows.find(row => row.orgId === orgId && row.id === id) ?? null,
    findByExternalId: async ({
      orgId,
      externalId,
    }: {
      orgId: string;
      externalId: string;
    }): Promise<SourceControlInstallation | null> =>
      this.installationsRows.find(row => row.orgId === orgId && row.externalId === externalId) ?? null,
    upsert: async (input: UpsertSourceControlInstallationInput): Promise<SourceControlInstallation> => {
      const existing = this.installationsRows.find(
        row => row.orgId === input.orgId && row.externalId === input.externalId,
      );
      if (existing) {
        Object.assign(existing, {
          connectedByUserId: input.connectedByUserId,
          accountName: input.accountName ?? null,
          accountType: input.accountType ?? null,
          providerMetadata: input.providerMetadata ?? {},
        });
        return existing;
      }
      const created: SourceControlInstallation = {
        id: globalThis.crypto.randomUUID(),
        integrationId: this.integrationId,
        orgId: input.orgId,
        connectedByUserId: input.connectedByUserId,
        externalId: input.externalId,
        accountName: input.accountName ?? null,
        accountType: input.accountType ?? null,
        providerMetadata: input.providerMetadata ?? {},
        createdAt: new Date(),
      };
      this.installationsRows.push(created);
      return created;
    },
    delete: async ({ orgId, id }: { orgId: string; id: string }): Promise<boolean> => {
      const index = this.installationsRows.findIndex(row => row.orgId === orgId && row.id === id);
      if (index < 0) return false;
      this.installationsRows.splice(index, 1);
      this.#linkedRepositoriesChanged();
      return true;
    },
  };

  readonly repositories = {
    list: async ({ orgId, installationId }: { orgId: string; installationId: string }) => {
      const installation = await this.installations.get({ orgId, id: installationId });
      return installation ? this.repositoriesRows.filter(row => row.installationId === installationId) : [];
    },
    get: async ({ orgId, id }: { orgId: string; id: string }): Promise<SourceControlRepository | null> => {
      const row = this.repositoriesRows.find(candidate => candidate.id === id);
      if (!row) return null;
      return (await this.installations.get({ orgId, id: row.installationId })) ? row : null;
    },
    findByExternalId: async ({ orgId, externalId }: { orgId: string; externalId: string }) => {
      for (const row of this.repositoriesRows) {
        if (row.externalId !== externalId) continue;
        if (await this.installations.get({ orgId, id: row.installationId })) return row;
      }
      return null;
    },
    findBySlug: async ({ orgId, installationId, slug }: { orgId: string; installationId: string; slug: string }) => {
      const rows = await this.repositories.list({ orgId, installationId });
      return rows.find(row => row.slug === slug) ?? null;
    },
    upsert: async ({
      orgId,
      input,
    }: {
      orgId: string;
      input: UpsertSourceControlRepositoryInput;
    }): Promise<SourceControlRepository> => {
      if (!(await this.installations.get({ orgId, id: input.installationId }))) {
        throw new Error('Source-control installation not found');
      }
      const existing = this.repositoriesRows.find(
        row => row.installationId === input.installationId && row.externalId === input.externalId,
      );
      const now = new Date();
      if (existing) {
        Object.assign(existing, {
          slug: input.slug,
          defaultBranch: input.defaultBranch,
          providerMetadata: input.providerMetadata ?? {},
          updatedAt: now,
        });
        return existing;
      }
      const created: SourceControlRepository = {
        id: globalThis.crypto.randomUUID(),
        installationId: input.installationId,
        externalId: input.externalId,
        slug: input.slug,
        defaultBranch: input.defaultBranch,
        providerMetadata: input.providerMetadata ?? {},
        createdAt: now,
        updatedAt: now,
      };
      this.repositoriesRows.push(created);
      return created;
    },
    migrateInstallation: async ({
      orgId,
      id,
      newInstallationId,
    }: {
      orgId: string;
      id: string;
      newInstallationId: string;
    }) => {
      const existing = await this.repositories.get({ orgId, id });
      if (!existing) {
        throw new Error(`Repository ${id} not found in organization ${orgId}`);
      }
      if (!(await this.installations.get({ orgId, id: newInstallationId }))) {
        throw new Error('Source-control installation not found');
      }
      // Check if a repository with the same external_id exists under the new installation
      const conflict = this.repositoriesRows.find(
        row => row.installationId === newInstallationId && row.externalId === existing.externalId,
      );
      if (conflict) {
        // Return the existing repository under the new installation
        return conflict;
      }
      // Update the repository's installation
      existing.installationId = newInstallationId;
      existing.updatedAt = new Date();
      // Migrate dependent connections to the new installation
      for (const conn of this.connectionsRows) {
        if (conn.installationId === existing.installationId) {
          conn.installationId = newInstallationId;
        }
      }
      this.#linkedRepositoriesChanged();
      return existing;
    },
  };

  readonly connections = {
    list: async ({ factoryProjectId }: { orgId: string; factoryProjectId: string }) =>
      this.connectionsRows.filter(row => row.factoryProjectId === factoryProjectId),
    listWithRepositories: async ({
      orgId,
      factoryProjectIds,
    }: {
      orgId: string;
      factoryProjectIds: string[];
    }): Promise<ProjectConnectionWithRepositories[]> => {
      const connections: ProjectConnectionWithRepositories[] = [];
      for (const row of this.connectionsRows.filter(candidate =>
        factoryProjectIds.includes(candidate.factoryProjectId),
      )) {
        const installation = await this.installations.get({ orgId, id: row.installationId });
        if (!installation) continue;
        const links = this.projectRepositoriesRows.filter(link => link.connectionId === row.id);
        connections.push({
          ...row,
          installation,
          repositories: await Promise.all(
            links.map(async link => ({
              ...link,
              repository: await this.repositories.get({ orgId, id: link.repositoryId }),
            })),
          ),
        });
      }
      return connections;
    },
    get: async ({ orgId, id }: { orgId: string; id: string }): Promise<ProjectSourceControlConnection | null> => {
      const row = this.connectionsRows.find(candidate => candidate.id === id);
      if (!row) return null;
      return (await this.installations.get({ orgId, id: row.installationId })) ? row : null;
    },
    create: async (input: CreateProjectSourceControlConnectionInput): Promise<ProjectSourceControlConnection> => {
      if (!(await this.installations.get({ orgId: input.orgId, id: input.installationId }))) {
        throw new Error('Source-control installation not found');
      }
      const existing = this.connectionsRows.find(
        row =>
          row.factoryProjectId === input.factoryProjectId &&
          row.integrationId === this.integrationId &&
          row.installationId === input.installationId,
      );
      if (existing) return existing;
      const created: ProjectSourceControlConnection = {
        id: globalThis.crypto.randomUUID(),
        factoryProjectId: input.factoryProjectId,
        integrationId: this.integrationId,
        installationId: input.installationId,
        createdByUserId: input.createdByUserId,
        createdAt: new Date(),
      };
      this.connectionsRows.push(created);
      this.#linkedRepositoriesChanged();
      return created;
    },
    delete: async ({ orgId, id }: { orgId: string; id: string }): Promise<boolean> => {
      if (!(await this.connections.get({ orgId, id }))) return false;
      for (const link of this.projectRepositoriesRows.filter(row => row.connectionId === id)) {
        await this.projectRepositories.unlink({ orgId, id: link.id });
      }
      this.connectionsRows.splice(0, this.connectionsRows.length, ...this.connectionsRows.filter(row => row.id !== id));
      this.#linkedRepositoriesChanged();
      return true;
    },
  };

  readonly projectRepositories = {
    list: async ({ orgId, connectionId }: { orgId: string; connectionId: string }) =>
      (await this.connections.get({ orgId, id: connectionId }))
        ? this.projectRepositoriesRows.filter(row => row.connectionId === connectionId)
        : [],
    listConfiguredExternalKeys: async (): Promise<ConfiguredExternalRepositoryKey[]> => {
      const keys = new Map<string, ConfiguredExternalRepositoryKey>();
      for (const connection of this.connectionsRows.filter(row => row.integrationId === this.integrationId)) {
        const installation = this.installationsRows.find(row => row.id === connection.installationId);
        if (!installation) continue;
        for (const link of this.projectRepositoriesRows.filter(row => row.connectionId === connection.id)) {
          const repository = this.repositoriesRows.find(row => row.id === link.repositoryId);
          if (!repository) continue;
          keys.set(`${installation.externalId}\u0000${repository.externalId}`, {
            installationExternalId: installation.externalId,
            repositoryExternalId: repository.externalId,
          });
        }
      }
      return [...keys.values()];
    },
    listByExternalRepository: async ({
      installationExternalId,
      repositoryExternalId,
    }: {
      installationExternalId: string;
      repositoryExternalId: string;
    }): Promise<ExternalRepositoryProjectTarget[]> => {
      const targets: ExternalRepositoryProjectTarget[] = [];
      for (const installation of this.installationsRows.filter(row => row.externalId === installationExternalId)) {
        const repository = this.repositoriesRows.find(
          row => row.installationId === installation.id && row.externalId === repositoryExternalId,
        );
        if (!repository) continue;
        for (const projectRepository of this.projectRepositoriesRows.filter(
          row => row.repositoryId === repository.id,
        )) {
          const connection = this.connectionsRows.find(
            row =>
              row.id === projectRepository.connectionId &&
              row.installationId === installation.id &&
              row.integrationId === this.integrationId,
          );
          if (!connection) continue;
          targets.push({
            orgId: installation.orgId,
            factoryProjectId: connection.factoryProjectId,
            projectRepository,
          });
        }
      }
      return targets;
    },
    listByProject: async ({ orgId, factoryProjectId }: { orgId: string; factoryProjectId: string }) => {
      const connectionIds = new Set(
        (await this.connections.list({ orgId, factoryProjectId }))
          .filter(row => row.integrationId === this.integrationId)
          .map(row => row.id),
      );
      return this.projectRepositoriesRows
        .filter(row => connectionIds.has(row.connectionId))
        .sort((a, b) => a.position - b.position || a.createdAt.getTime() - b.createdAt.getTime());
    },
    get: async ({ orgId, id }: { orgId: string; id: string }): Promise<ProjectRepository | null> => {
      const row = this.projectRepositoriesRows.find(candidate => candidate.id === id);
      if (!row) return null;
      return (await this.connections.get({ orgId, id: row.connectionId })) ? row : null;
    },
    link: async (input: LinkProjectRepositoryInput): Promise<ProjectRepository> => {
      const connection = await this.connections.get({ orgId: input.orgId, id: input.connectionId });
      const repository = await this.repositories.get({ orgId: input.orgId, id: input.repositoryId });
      if (!connection || !repository || repository.installationId !== connection.installationId) {
        throw new Error('Source-control connection or repository not found');
      }
      const existing = this.projectRepositoriesRows.find(
        row => row.connectionId === input.connectionId && row.repositoryId === input.repositoryId,
      );
      if (existing) return existing;
      // Mirrors base.ts: order and dedupe span every connection of the project.
      const siblingConnectionIds = new Set(
        this.connectionsRows.filter(row => row.factoryProjectId === connection.factoryProjectId).map(row => row.id),
      );
      const siblings = this.projectRepositoriesRows.filter(row => siblingConnectionIds.has(row.connectionId));
      const position = 1 + Math.max(0, ...siblings.map(row => row.position));
      const inEnvironment = !siblings.some(
        row =>
          row.inEnvironment &&
          this.repositoriesRows.find(candidate => candidate.id === row.repositoryId)?.slug === repository.slug,
      );
      const now = new Date();
      const created: ProjectRepository = {
        id: globalThis.crypto.randomUUID(),
        connectionId: input.connectionId,
        repositoryId: input.repositoryId,
        branch: input.branch ?? null,
        setupCommand: input.setupCommand ?? null,
        teardownCommand: input.teardownCommand ?? null,
        position,
        inEnvironment,
        lastBuildStatus: 'unbuilt',
        lastBuildError: null,
        createdAt: now,
        updatedAt: now,
      };
      this.projectRepositoriesRows.push(created);
      this.#linkedRepositoriesChanged();
      return created;
    },
    update: async ({
      orgId,
      id,
      input,
    }: {
      orgId: string;
      id: string;
      input: UpdateProjectRepositoryInput;
    }): Promise<ProjectRepository | null> => {
      const row = await this.projectRepositories.get({ orgId, id });
      if (!row) return null;
      Object.assign(row, input, { updatedAt: new Date() });
      return row;
    },
    setBuildStatus: async ({
      orgId,
      id,
      status,
      error,
    }: SetProjectRepositoryBuildStatusInput): Promise<ProjectRepository | null> => {
      const row = await this.projectRepositories.get({ orgId, id });
      if (!row) return null;
      Object.assign(row, {
        lastBuildStatus: status,
        lastBuildError: error ?? null,
        updatedAt: new Date(),
      });
      return row;
    },
    unlink: async ({ orgId, id }: { orgId: string; id: string }): Promise<boolean> => {
      if (!(await this.projectRepositories.get({ orgId, id }))) return false;
      const sessionIds = new Set(this.sessionsRows.filter(row => row.projectRepositoryId === id).map(r => r.sessionId));
      this.sessionRepositoriesRows = this.sessionRepositoriesRows.filter(
        row => row.projectRepositoryId !== id && !sessionIds.has(row.sessionId),
      );
      this.sessionsRows.splice(
        0,
        this.sessionsRows.length,
        ...this.sessionsRows.filter(row => row.projectRepositoryId !== id),
      );
      this.projectRepositoriesRows.splice(
        0,
        this.projectRepositoriesRows.length,
        ...this.projectRepositoriesRows.filter(row => row.id !== id),
      );
      this.#linkedRepositoriesChanged();
      return true;
    },
  };

  readonly sessions = {
    list: async ({ projectRepositoryId, viewerUserId }: { projectRepositoryId: string; viewerUserId: string }) =>
      this.sessionsRows.filter(
        row =>
          row.projectRepositoryId === projectRepositoryId &&
          (row.visibility !== 'private' || row.userId === viewerUserId),
      ),
    listByProjectRepository: async ({ projectRepositoryId }: { projectRepositoryId: string }) =>
      this.sessionsRows.filter(row => row.projectRepositoryId === projectRepositoryId),
    listSharedByProject: async ({ orgId, factoryProjectId }: { orgId: string; factoryProjectId: string }) =>
      Object.freeze(this.#linkedProjectSessions(orgId, factoryProjectId)),
    listByProject: async ({
      orgId,
      factoryProjectId,
      viewerUserId,
    }: {
      orgId: string;
      factoryProjectId: string;
      viewerUserId: string;
    }) => this.#linkedProjectSessions(orgId, factoryProjectId).filter(row => isSeenBy(row, viewerUserId)),
    getBySessionId: async (sessionId: string): Promise<SourceControlSession | null> => {
      const row = this.sessionsRows.find(candidate => candidate.sessionId === sessionId);
      if (!row) return null;
      // Mirrors base.ts: a session whose project-repository link is gone does not resolve.
      return this.projectRepositoriesRows.some(link => link.id === row.projectRepositoryId) ? row : null;
    },
    listByOrigin: async ({ orgId, originSessionId }: { orgId: string; originSessionId: string }) =>
      this.sessionsRows.filter(
        row =>
          row.orgId === orgId &&
          row.originSessionId === originSessionId &&
          // Mirrors base.ts: only sessions on this integration's links resolve.
          this.projectRepositoriesRows.some(link => link.id === row.projectRepositoryId),
      ),
    rename: async ({ sessionId, title }: { sessionId: string; title: string }): Promise<void> => {
      const row = this.sessionsRows.find(candidate => candidate.sessionId === sessionId);
      if (row) {
        row.title = title;
        row.updatedAt = new Date();
      }
    },
    setOriginMuted: async ({ sessionId, muted }: { sessionId: string; muted: boolean }): Promise<void> => {
      const row = this.sessionsRows.find(candidate => candidate.sessionId === sessionId);
      if (row) {
        row.originMutedAt = muted ? new Date() : null;
        row.updatedAt = new Date();
      }
    },
    setVisibility: async ({
      sessionId,
      visibility,
      expectedUserId,
    }: {
      sessionId: string;
      visibility: SourceControlSessionVisibility;
      expectedUserId: string;
    }): Promise<SourceControlSession | null> => {
      const row = this.sessionsRows.find(candidate => candidate.sessionId === sessionId);
      if (!row || row.userId !== expectedUserId) return null;
      row.visibility = visibility;
      row.updatedAt = new Date();
      return row;
    },
    getForBranch: async (args: SessionBranchKey): Promise<SourceControlSession | null> =>
      this.sessionsRows.find(
        row =>
          ('factoryProjectId' in args
            ? row.factoryProjectId === args.factoryProjectId &&
              // Mirrors base.ts: only sessions on this integration's links resolve.
              this.projectRepositoriesRows.some(link => link.id === row.projectRepositoryId)
            : row.projectRepositoryId === args.projectRepositoryId) &&
          row.userId === args.userId &&
          row.branch === args.branch,
      ) ?? null,
    create: async (input: CreateSourceControlSessionInput): Promise<SourceControlSession> => {
      const link = this.projectRepositoriesRows.find(row => row.id === input.projectRepositoryId);
      const connection = link && this.connectionsRows.find(row => row.id === link.connectionId);
      if (!connection) throw new Error('Project repository not found for this integration.');
      if (input.factoryProjectId !== undefined && input.factoryProjectId !== connection.factoryProjectId) {
        throw new Error('Session factory does not match the repository link.');
      }
      const factoryProjectId = connection.factoryProjectId;
      // Mirrors base.ts: reuse is keyed by the link; another link's branch is a unique violation below.
      const existing = await this.sessions.getForBranch({
        projectRepositoryId: input.projectRepositoryId,
        userId: input.userId,
        branch: input.branch,
      });
      if (existing) return existing;
      // Both checks stay synchronous with the push below so concurrent creates see each other, as a unique index would.
      if (this.sessionsRows.some(row => row.sessionId === input.sessionId)) {
        throw new UniqueViolationError('Source-control session ID already exists');
      }
      if (
        this.sessionsRows.some(
          row =>
            row.factoryProjectId === factoryProjectId && row.userId === input.userId && row.branch === input.branch,
        )
      ) {
        throw new UniqueViolationError('Source-control session branch already exists in this factory');
      }
      const now = new Date();
      const { origin, ...fields } = input;
      const session: SourceControlSession = {
        id: globalThis.crypto.randomUUID(),
        ...fields,
        factoryProjectId,
        title: input.title ?? null,
        visibility: input.visibility ?? 'org',
        originSessionId: origin?.sessionId ?? null,
        originThreadId: origin?.threadId ?? null,
        originMutedAt: null,
        sandboxId: null,
        sandboxWorkdir: null,
        materializedAt: null,
        firstMessageAt: null,
        firstMeaningfulExecAt: null,
        createdAt: now,
        updatedAt: now,
      };
      this.sessionsRows.push(session);
      return session;
    },
    setSandboxUser: async ({ sessionId, userId }: { sessionId: string; userId: string | null }) => {
      const session = this.sessionsRows.find(row => row.sessionId === sessionId);
      if (!session) throw new Error(`Factory session ${sessionId} not found`);
      if (session.sandboxUserId === userId) return session;
      if (session.sandboxUserId || session.sandboxId || session.materializedAt) {
        throw new Error(`Factory session ${sessionId} cannot change its sandbox credential actor`);
      }
      const updated = { ...session, sandboxUserId: userId, updatedAt: new Date() };
      this.sessionsRows[this.sessionsRows.indexOf(session)] = updated;
      return updated;
    },
    transferOwner: async ({
      sessionId,
      expectedUserId,
      toUserId,
      releaseSandbox,
    }: {
      sessionId: string;
      expectedUserId: string;
      toUserId: string;
      releaseSandbox?: boolean;
    }) => {
      const index = this.sessionsRows.findIndex(row => row.sessionId === sessionId);
      const session = this.sessionsRows[index] ?? null;
      if (!session || session.userId !== expectedUserId || session.visibility === 'private') {
        return { status: 'conflict' as const, reason: 'stale_owner' as const, session };
      }
      if (session.userId === toUserId) return { status: 'updated' as const, session };
      // Mirrors base.ts: the branch is unique per repository link and per Factory.
      const branchOwned = this.sessionsRows.some(
        row =>
          row.id !== session.id &&
          row.userId === toUserId &&
          row.branch === session.branch &&
          (row.projectRepositoryId === session.projectRepositoryId ||
            (session.factoryProjectId !== null && row.factoryProjectId === session.factoryProjectId)),
      );
      if (branchOwned) return { status: 'conflict' as const, reason: 'branch_owned' as const, session };
      // A new row, so a caller holding the old one keeps its pre-transfer snapshot like base.ts.
      const updated = {
        ...session,
        userId: toUserId,
        ...(releaseSandbox ? { sandboxId: null, sandboxWorkdir: '', sandboxCredentialMode: null } : {}),
        updatedAt: new Date(),
      };
      this.sessionsRows[index] = updated;
      return {
        status: 'updated' as const,
        session: updated,
        ...(releaseSandbox ? { releasedSandboxId: session.sandboxId } : {}),
      };
    },
    setSandbox: async ({
      id,
      sandboxId,
      sandboxWorkdir,
      sandboxCredentialMode,
      expectedUserId,
    }: {
      id: string;
      sandboxId: string | null;
      sandboxWorkdir: string;
      sandboxCredentialMode?: 'vault' | 'token';
      expectedUserId?: string;
    }) => {
      const row = this.sessionsRows.find(candidate => candidate.id === id);
      if (row && (expectedUserId === undefined || row.userId === expectedUserId)) {
        Object.assign(row, {
          sandboxCredentialMode: sandboxId
            ? (sandboxCredentialMode ?? (row.sandboxId === sandboxId ? row.sandboxCredentialMode : null))
            : null,
          sandboxId,
          sandboxWorkdir,
          updatedAt: new Date(),
        });
      }
    },
    markMaterialized: async ({ id }: { id: string }) => {
      const row = this.sessionsRows.find(candidate => candidate.id === id);
      if (row && row.materializedAt === null) Object.assign(row, { materializedAt: new Date(), updatedAt: new Date() });
    },
    markFirstMessage: async ({ sessionId }: { sessionId: string }) => {
      const row = this.sessionsRows.find(candidate => candidate.sessionId === sessionId);
      if (row && row.firstMessageAt === null) Object.assign(row, { firstMessageAt: new Date(), updatedAt: new Date() });
    },
    markFirstMeaningfulExec: async ({ sessionId }: { sessionId: string }) => {
      const row = this.sessionsRows.find(candidate => candidate.sessionId === sessionId);
      if (row && row.firstMeaningfulExecAt === null) {
        Object.assign(row, { firstMeaningfulExecAt: new Date(), updatedAt: new Date() });
      }
    },
    delete: async (id: string) => {
      const row = this.sessionsRows.find(candidate => candidate.id === id);
      if (row) {
        this.sessionRepositoriesRows = this.sessionRepositoriesRows.filter(r => r.sessionId !== row.sessionId);
      }
      this.sessionsRows.splice(0, this.sessionsRows.length, ...this.sessionsRows.filter(row => row.id !== id));
    },
  };

  readonly sessionRepositories = {
    upsert: async (input: UpsertSessionRepositoryInput): Promise<SourceControlSessionRepository> => {
      const now = new Date();
      const existing = this.sessionRepositoriesRows.find(
        row => row.sessionId === input.sessionId && row.projectRepositoryId === input.projectRepositoryId,
      );
      if (existing) {
        if (input.branch !== undefined) {
          existing.branch = input.branch;
          existing.pushedAt = input.pushedAt ?? now;
        } else if (input.pushedAt) {
          existing.pushedAt = input.pushedAt;
        }
        if (input.changeRequestId !== undefined) existing.changeRequestId = input.changeRequestId;
        if (input.changeRequestUrl !== undefined) existing.changeRequestUrl = input.changeRequestUrl;
        existing.updatedAt = now;
        return existing;
      }
      const branch = input.branch ?? input.fallbackBranch;
      if (!branch) throw new Error('A session repository row needs a branch when it is first recorded.');
      const created: SourceControlSessionRepository = {
        id: globalThis.crypto.randomUUID(),
        sessionId: input.sessionId,
        projectRepositoryId: input.projectRepositoryId,
        branch,
        changeRequestId: input.changeRequestId ?? null,
        changeRequestUrl: input.changeRequestUrl ?? null,
        pushedAt: input.pushedAt ?? now,
        updatedAt: now,
        createdAt: now,
      };
      this.sessionRepositoriesRows.push(created);
      return created;
    },
    listBySession: async ({ sessionId }: { sessionId: string }): Promise<SourceControlSessionRepository[]> =>
      this.sessionRepositoriesRows.filter(row => row.sessionId === sessionId),
  };
}
