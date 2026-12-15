import { resolveKnowledgeSessionScopes } from '@mastra/code-sdk/knowledge-scope';
import type { MastraCodeState } from '@mastra/code-sdk/schema';

import { describe, expect, it, vi } from 'vitest';

import type { SourceControlSession } from '../storage/domains/source-control/base.js';
import { hydrateSessionMemorySettings, restoreSessionFactoryProject } from './memory-settings-hydration.js';
import type {
  MemorySettingsHydrationDependencies,
  MemorySettingsHydrationSession,
} from './memory-settings-hydration.js';

function createSession(state: MastraCodeState = {}) {
  return {
    identity: { getId: () => 'session-1' },
    state: {
      get: () => state,
      set: vi.fn(async updates => Object.assign(state, updates)),
    },
  } satisfies MemorySettingsHydrationSession;
}

function sourceControlRow(overrides: Partial<SourceControlSession> = {}): SourceControlSession {
  return {
    id: 'row-1',
    sessionId: 'session-1',
    projectRepositoryId: 'repo-1',
    factoryProjectId: 'project-1',
    orgId: 'org-1',
    userId: 'user-1',
    branch: 'user/session-1',
    title: null,
    visibility: 'private',
    baseBranch: 'main',
    sandboxId: null,
    sandboxWorkdir: null,
    materializedAt: null,
    firstMessageAt: null,
    firstMeaningfulExecAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function createDependencies(
  row: SourceControlSession | null = sourceControlRow(),
): MemorySettingsHydrationDependencies {
  return {
    sourceControl: { sessions: { getBySessionId: vi.fn().mockResolvedValue(row) } },
  };
}

describe('hydrateSessionMemorySettings', () => {
  it('seeds the tenant org from the session source-control row', async () => {
    const session = createSession();
    const dependencies = createDependencies();

    await hydrateSessionMemorySettings(session, dependencies);

    expect(dependencies.sourceControl.sessions.getBySessionId).toHaveBeenCalledExactlyOnceWith('session-1');
    expect(session.state.set).toHaveBeenCalledWith({ factoryOrgId: 'org-1' });
  });

  it('overwrites a stale org with the authoritative row org', async () => {
    const session = createSession({ factoryOrgId: 'stale-org' });

    await hydrateSessionMemorySettings(session, createDependencies());

    expect(session.state.set).toHaveBeenCalledWith({ factoryOrgId: 'org-1' });
  });

  it('marks the session unresolved when it has no source-control row', async () => {
    const session = createSession();

    await hydrateSessionMemorySettings(session, createDependencies(null));

    expect(session.state.set).toHaveBeenCalledWith({ factoryOrgUnresolved: true });
  });

  it('re-resolves a tagged session whose stored org is blank', async () => {
    const session = createSession({ factoryProjectId: 'project-1', factoryOrgId: '   ' });

    await hydrateSessionMemorySettings(session, createDependencies());

    expect(session.state.set).toHaveBeenCalledWith({ factoryOrgId: 'org-1' });
  });

  it('skips fully hydrated factory-run sessions owned by the start coordinator', async () => {
    const session = createSession({ factoryProjectId: 'project-1', factoryOrgId: 'org-1' });
    const dependencies = createDependencies();

    await hydrateSessionMemorySettings(session, dependencies);

    expect(dependencies.sourceControl.sessions.getBySessionId).not.toHaveBeenCalled();
    expect(session.state.set).not.toHaveBeenCalled();
  });

  it('warns and marks the org unresolved when lookup fails', async () => {
    const session = createSession();
    const dependencies = createDependencies();
    dependencies.sourceControl.sessions.getBySessionId = vi.fn().mockRejectedValue(new Error('storage down'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(hydrateSessionMemorySettings(session, dependencies)).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      '[Factory session hydration] Unable to resolve the session organization.',
      expect.any(Error),
    );
    expect(session.state.set).toHaveBeenCalledWith({ factoryOrgUnresolved: true });
    warn.mockRestore();
  });

  it('leaves the Factory project for the hook that runs after default-model hydration', async () => {
    const session = createSession({ factoryOrgUnresolved: true });

    await hydrateSessionMemorySettings(session, createDependencies());

    expect(session.state.set).not.toHaveBeenCalledWith(expect.objectContaining({ factoryProjectId: 'project-1' }));
    expect(session.state.get()?.factoryProjectId).toBeUndefined();
  });
});

describe('restoreSessionFactoryProject', () => {
  it('restores the Factory project and repository onto a rebuilt user session', async () => {
    const session = createSession({ factoryOrgId: 'org-1' });

    await restoreSessionFactoryProject(session, createDependencies());

    expect(session.state.set).toHaveBeenCalledExactlyOnceWith({
      factoryProjectId: 'project-1',
      projectRepositoryId: 'repo-1',
    });
  });

  it('leaves a session that already names its project untouched', async () => {
    const session = createSession({ factoryOrgId: 'org-1', factoryProjectId: 'project-run' });
    const dependencies = createDependencies();

    await restoreSessionFactoryProject(session, dependencies);

    expect(dependencies.sourceControl.sessions.getBySessionId).not.toHaveBeenCalled();
    expect(session.state.set).not.toHaveBeenCalled();
  });

  it('leaves the project unset when the row names no Factory', async () => {
    const session = createSession({ factoryOrgId: 'org-1' });

    await restoreSessionFactoryProject(session, createDependencies(sourceControlRow({ factoryProjectId: null })));

    expect(session.state.set).not.toHaveBeenCalled();
  });

  it('restores the project without a repository link when the row has none', async () => {
    const session = createSession({ factoryOrgId: 'org-1' });

    await restoreSessionFactoryProject(session, createDependencies(sourceControlRow({ projectRepositoryId: null })));

    expect(session.state.set).toHaveBeenCalledExactlyOnceWith({ factoryProjectId: 'project-1' });
  });

  it.each([
    ['has no organization', {}],
    ['is in another organization', { factoryOrgId: 'org-2' }],
  ])('does not restore the project when the session %s', async (_label, state) => {
    const session = createSession(state);

    await restoreSessionFactoryProject(session, createDependencies());

    expect(session.state.set).not.toHaveBeenCalled();
  });

  it('warns and leaves the session without a project when the lookup fails', async () => {
    const session = createSession({ factoryOrgId: 'org-1' });
    const dependencies = createDependencies();
    dependencies.sourceControl.sessions.getBySessionId = vi.fn().mockRejectedValue(new Error('storage down'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(restoreSessionFactoryProject(session, dependencies)).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      '[Factory session hydration] Unable to restore the session project.',
      expect.any(Error),
    );
    expect(session.state.set).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  // A Factory without deploy `scopes` gives sessions no host scopes, so each acts with its own org and project.
  it('keeps the project Knowledge scope after a rebuild', async () => {
    const session = createSession({ factoryOrgUnresolved: true });
    const dependencies = createDependencies();

    await hydrateSessionMemorySettings(session, dependencies);
    await restoreSessionFactoryProject(session, dependencies);

    expect(resolveKnowledgeSessionScopes(session.state.get())).toEqual({
      resolved: true,
      scopes: ['org:org-1', 'project:project-1'],
    });
  });
});
