import type { FactorySandboxContext } from '@mastra/core/workspace';
import type { RepositoryAccess } from '../capabilities/version-control.js';
import { repositoryDirectoryName } from '../sandbox/workdir.js';
import type { FactoryProject, FactoryProjectsStorage } from '../storage/domains/projects/base.js';
import type { ProjectRepository, SourceControlRepository } from '../storage/domains/source-control/base.js';

export interface SessionEnvironmentRepo {
  projectRepositoryId: string;
  repositoryId: string;
  slug: string;
  /** The session's base branch: the link's branch when set, else the repository default. */
  defaultBranch: string;
  /** The repository's own default branch, which the template image clones and pins. */
  templateBranch: string;
  position: number;
  setupCommand: string | undefined;
  teardownCommand: string | undefined;
}

/** The session's factory environment, resolved from the project and its `inEnvironment` links. */
export interface SessionEnvironment {
  /** The factory's display name. */
  factoryName: string;
  repos: SessionEnvironmentRepo[];
  workspaceSetupCommand: string | undefined;
  /** Only an absolute root is passed on; the templates reject anything else. */
  workingDirectory: string | undefined;
  /** The project's stored provider settings document, `{}` when nothing was set. */
  settings: Record<string, unknown>;
}

/**
 * The lookup an inheriting project needs: enough of the projects store to load the row it
 * names as its parent. Passed in rather than reached for, because the stores a resolver gets
 * are the ones its caller already holds.
 */
export type ProjectsLookup = Pick<FactoryProjectsStorage, 'getById'>;

/**
 * The source-control reads an environment resolves through: one integration's links and the
 * repository rows behind them. A handle satisfies it; so does a fan-out over several, which is
 * how a read path that covers every integration resolves the same environment a session boots.
 */
export interface EnvironmentSourceControl {
  projectRepositories: {
    listByProject(args: { orgId: string; factoryProjectId: string }): Promise<ProjectRepository[]>;
  };
  repositories: { get(args: { orgId: string; id: string }): Promise<SourceControlRepository | null> };
}

/**
 * The project's environment as a session (or an environment build) sees it:
 * every `inEnvironment` link under this source-control integration in
 * position order, plus the project's settings, setup command and workdir.
 *
 * A project that names a parent resolves as the parent's environment with its
 * own on top: its repositories when it has any, otherwise the parent's; its
 * settings merged over the parent's; its setup command and workdir where it
 * set them. One hop only, and a parent that is missing, is the project itself,
 * or belongs to another organization is refused rather than quietly resolved
 * as if there were no parent.
 */
export async function resolveProjectEnvironment(
  storage: EnvironmentSourceControl,
  project: FactoryProject,
  projects?: ProjectsLookup,
): Promise<SessionEnvironment> {
  const parent = await resolveEnvironmentParent(projects, project);
  const environment = await collectEnvironment(storage, project);
  if (!parent) return environment;
  return inheritEnvironment(environment, await collectEnvironment(storage, parent));
}

/** The row a project inherits its environment from, or undefined when it stands alone. */
async function resolveEnvironmentParent(
  projects: ProjectsLookup | undefined,
  project: FactoryProject,
): Promise<FactoryProject | undefined> {
  const parentId = project.parentId;
  if (!parentId) return undefined;
  if (parentId === project.id) {
    throw new Error(`[Mastra Factory] Project ${project.id} names itself as its environment parent`);
  }
  if (!projects) {
    throw new Error(
      `[Mastra Factory] Project ${project.id} inherits its environment from ${parentId}, but no project store was given to load it`,
    );
  }
  const parent = await projects.getById({ id: parentId });
  if (!parent) {
    throw new Error(
      `[Mastra Factory] Project ${project.id} inherits its environment from ${parentId}, which no longer exists`,
    );
  }
  if (parent.orgId !== project.orgId) {
    throw new Error(
      `[Mastra Factory] Project ${project.id} inherits its environment from ${parentId}, which belongs to another organization`,
    );
  }
  if (parent.parentId) {
    // Inheritance is one hop: a chain would make what a session boots depend on rows the
    // caller never named. Said out loud rather than silently stopping at the parent.
    console.warn('[Mastra Factory] Environment parent names a parent of its own; only one hop is followed', {
      orgId: project.orgId,
      factoryProjectId: project.id,
      parentProjectId: parent.id,
    });
  }
  return parent;
}

/** One project row's own environment: its links, settings, setup command and workdir. */
async function collectEnvironment(
  storage: EnvironmentSourceControl,
  project: FactoryProject,
): Promise<SessionEnvironment> {
  const orgId = project.orgId;
  const links = (await storage.projectRepositories.listByProject({ orgId, factoryProjectId: project.id }))
    .filter(link => link.inEnvironment)
    .sort((a, b) => a.position - b.position || a.createdAt.getTime() - b.createdAt.getTime());
  const repos: SessionEnvironmentRepo[] = [];
  const directories = new Set<string>();
  for (const link of links) {
    const repository = await storage.repositories.get({ orgId, id: link.repositoryId });
    if (!repository) {
      console.warn('[Mastra Factory] Environment repository link has no repository row; skipping it', {
        orgId,
        factoryProjectId: project.id,
        projectRepositoryId: link.id,
      });
      continue;
    }
    // Two repositories that share a directory name would clobber each other's
    // checkout under the root (and the template refuses them); the earlier
    // position wins, the later link is left out of this boot.
    const directory = repositoryDirectoryName(repository.slug);
    if (directories.has(directory)) {
      console.warn(
        '[Mastra Factory] Environment repository shares its directory name with an earlier one; skipping it',
        {
          orgId,
          factoryProjectId: project.id,
          projectRepositoryId: link.id,
          slug: repository.slug,
          directory,
        },
      );
      continue;
    }
    directories.add(directory);
    repos.push({
      projectRepositoryId: link.id,
      repositoryId: repository.id,
      slug: repository.slug,
      defaultBranch: link.branch || repository.defaultBranch,
      templateBranch: repository.defaultBranch,
      position: link.position,
      setupCommand: link.setupCommand ?? undefined,
      teardownCommand: link.teardownCommand ?? undefined,
    });
  }
  const workdir = project.sandboxWorkingDirectory?.trim();
  return {
    factoryName: project.name,
    repos,
    workspaceSetupCommand: project.workspaceSetupCommand?.trim() || undefined,
    workingDirectory: workdir?.startsWith('/') ? workdir : undefined,
    settings: project.sandboxSettings ?? {},
  };
}

/**
 * What an inheriting project boots with: the parent's environment under the child's own.
 * A child holding repositories of its own replaces the parent's set rather than adding to
 * it, so a session always checks out one whole environment and never half of two. Settings
 * merge key by key with the child winning; a child that has a key unset takes the parent's,
 * since nothing in a stored settings document distinguishes "never set" from "cleared".
 */
function inheritEnvironment(child: SessionEnvironment, parent: SessionEnvironment): SessionEnvironment {
  return {
    factoryName: child.factoryName,
    repos: child.repos.length > 0 ? child.repos : parent.repos,
    workspaceSetupCommand: child.workspaceSetupCommand ?? parent.workspaceSetupCommand,
    workingDirectory: child.workingDirectory ?? parent.workingDirectory,
    settings: { ...parent.settings, ...child.settings },
  };
}

/**
 * The context fields the list form of the repo templates needs: one entry per
 * environment repository, each minting its own token at build time, with
 * `getRepositoryAccess` present but undefined (the two are mutually exclusive
 * for the template). Shared by session boot and environment builds so both
 * resolve the same template identity; `resolveHead` is only set when given.
 */
export function environmentSandboxContext(
  environment: SessionEnvironment,
  options: {
    orgId: string;
    getRepositoryAccess: (args: { orgId: string; repositoryId: string }) => Promise<RepositoryAccess>;
    resolveHead?: FactorySandboxContext['resolveHead'];
  },
): Omit<FactorySandboxContext, 'sessionId'> {
  return {
    setupCommand: undefined,
    getRepositoryAccess: undefined,
    repos: environment.repos.map(repo => ({
      getRepositoryAccess: () => options.getRepositoryAccess({ orgId: options.orgId, repositoryId: repo.repositoryId }),
      ...(repo.setupCommand ? { setupCommand: repo.setupCommand } : {}),
    })),
    ...(environment.workspaceSetupCommand ? { workspaceSetupCommand: environment.workspaceSetupCommand } : {}),
    // A repository whose setup fails still lands in the image, recorded in
    // `setup-failed`; the boot hook reports it failed without running it again.
    continueOnSetupFailure: true,
    ...(environment.workingDirectory ? { workingDirectory: environment.workingDirectory } : {}),
    ...(options.resolveHead ? { resolveHead: options.resolveHead } : {}),
  };
}
