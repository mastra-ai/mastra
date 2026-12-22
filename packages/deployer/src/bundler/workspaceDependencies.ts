import { readFileSync, realpathSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import type { IMastraLogger } from '@internal/core/logger';
import { findWorkspaces, findWorkspacesRoot, createWorkspacesCache, isRootWorkspace } from '@internal/find-workspaces';
import * as pkg from 'empathic/package';
import { ensureDir } from 'fs-extra';
import { slash } from '../build/utils';
import { DepsService } from '../services';
import { WORKSPACE_PLACEHOLDER_VERSION, withPlaceholderVersions } from '../services/deps';

export type WorkspacePackageInfo = {
  location: string;
  dependencies: Record<string, string> | undefined;
  version: string | undefined;
  exports?: unknown;
};

const isExportTargetImportable = (target: unknown): boolean => {
  if (!target) return false;
  if (typeof target === 'string') return true;
  if (Array.isArray(target)) return target.some(isExportTargetImportable);
  if (typeof target !== 'object') return false;

  return Object.values(target).some(isExportTargetImportable);
};

export const hasRootExport = (exportsField: unknown): boolean => {
  if (exportsField === undefined) return true;
  if (typeof exportsField === 'string' || Array.isArray(exportsField)) return isExportTargetImportable(exportsField);
  if (!exportsField || typeof exportsField !== 'object') return false;

  const exportMap = exportsField as Record<string, unknown>;
  const exportKeys = Object.keys(exportMap);
  if (exportKeys.length === 0) return false;
  if (Object.prototype.hasOwnProperty.call(exportMap, '.')) return isExportTargetImportable(exportMap['.']);
  if (exportKeys.some(key => key.startsWith('./'))) return false;

  return isExportTargetImportable(exportMap);
};

type TransitiveDependencyResult = {
  resolutions: Record<string, string>;
  usedWorkspacePackages: Set<string>;
};

/**
 * Create a shared cache for find-workspaces
 */
const workspacesCache = createWorkspacesCache();

function readDependencies(pkgJsonPath: string): Record<string, string> {
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf-8'));
  return { ...pkgJson.optionalDependencies, ...pkgJson.devDependencies, ...pkgJson.dependencies };
}

function dependsOnWorkspacePackage(pkgJsonPath: string | undefined, workspaceMap: Map<string, unknown>): boolean {
  if (!pkgJsonPath) return false;
  return Object.keys(readDependencies(pkgJsonPath)).some(name => workspaceMap.has(name));
}

/**
 * Whether every dependency is installed from outside the project. Package managers link a
 * workspace package to its source, so a copy that really lives in `node_modules` is not one.
 * A dependency that is not installed could be either, so it counts as local. Paths are compared
 * relative to the project, which may itself sit inside a `node_modules` folder.
 */
function onlyUsesInstalledPackages(pkgJsonPath: string): boolean {
  const projectDir = realpathSync(dirname(pkgJsonPath));
  return Object.entries(readDependencies(pkgJsonPath)).every(([name, version]) => {
    if (/^(workspace|file|link|portal):/.test(version)) return false;
    try {
      const installedPath = relative(projectDir, realpathSync(join(projectDir, 'node_modules', name)));
      return slash(installedPath).split('/').includes('node_modules');
    } catch {
      return false;
    }
  });
}

/**
 * A utility function around find-workspaces to get information about:
 * - Which workspace packages are available in the project
 * - What is the workspace root location
 * - Is the current package a workspace package
 *
 * Because `findWorkspacesRoot` only traverses up until it finds workspace information, but doesn't check if the current package is even part of the workspace. We rather want to return `null` for these cases because in other code paths we use `workspaceRoot || projectRoot` to determine the root of the project.
 *
 * @params dir - The directory to start searching from (default: `process.cwd()`)
 * @params location - The location of the current package (usually the directory containing the package.json)
 */
export async function getWorkspaceInformation({
  dir = process.cwd(),
  mastraEntryFile,
}: {
  dir?: string;
  mastraEntryFile: string;
}) {
  // 1) Get the location of the current package and its package.json
  const closestPkgJson = pkg.up({ cwd: dirname(mastraEntryFile) });
  const location = closestPkgJson ? dirname(slash(closestPkgJson)) : slash(process.cwd());

  // Finding workspace packages searches the whole project when the glob is recursive, which is
  // the default for a pnpm-workspace.yaml without `packages`. Skip it for a root app that is
  // not a member (#32301).
  const root = findWorkspacesRoot(dir, { cache: workspacesCache });
  if (
    closestPkgJson &&
    root &&
    slash(root.location) === location &&
    !isRootWorkspace(root.globs) &&
    onlyUsesInstalledPackages(closestPkgJson)
  ) {
    return {
      workspaceMap: new Map<string, WorkspacePackageInfo>(),
      workspaceRoot: undefined,
      isWorkspacePackage: false,
    };
  }

  // 2) Get all workspaces
  const workspaces = await findWorkspaces(dir, { cache: workspacesCache });
  const _workspaceMap = new Map(
    workspaces?.map(workspace => [
      workspace.package.name,
      {
        location: workspace.location,
        dependencies: workspace.package.dependencies,
        version: workspace.package.version,
        exports: workspace.package.exports,
      },
    ]) ?? [],
  );

  // 3) Check if the current package is part of the workspace. A root app that no glob
  // declares still counts when it depends on a workspace package (#33451).
  const rootLocation = root?.location;
  const isWorkspacePackage =
    (workspaces ?? []).some(ws => ws.location === location) ||
    (rootLocation !== undefined &&
      slash(rootLocation) === location &&
      dependsOnWorkspacePackage(closestPkgJson, _workspaceMap));

  // 4) Get the workspace root only if the current package is part of the workspace
  const workspaceRoot = isWorkspacePackage ? rootLocation : undefined;

  return {
    // If the current package is not part of the workspace, the bundling down the line shouldn't look at any workspace packages
    workspaceMap: isWorkspacePackage ? _workspaceMap : new Map<string, WorkspacePackageInfo>(),
    workspaceRoot,
    isWorkspacePackage,
  };
}

/**
 * Collects all transitive workspace dependencies and their TGZ paths
 */
export const collectTransitiveWorkspaceDependencies = async ({
  workspaceMap,
  initialDependencies,
  logger,
}: {
  workspaceMap: Map<string, WorkspacePackageInfo>;
  initialDependencies: Set<string>;
  logger: IMastraLogger;
}): Promise<TransitiveDependencyResult> => {
  const usedWorkspacePackages = new Set<string>();
  const queue: string[] = Array.from(initialDependencies);
  const resolutions: Record<string, string> = {};

  while (queue.length > 0) {
    const len = queue.length;
    for (let i = 0; i < len; i += 1) {
      const pkgName = queue.shift();
      if (!pkgName || usedWorkspacePackages.has(pkgName)) {
        continue;
      }

      const dep = workspaceMap.get(pkgName);
      if (!dep) continue;

      const root = findWorkspacesRoot();
      if (!root) {
        throw new Error('Could not find workspace root');
      }

      const depsService = new DepsService(root.location);
      depsService.__setLogger(logger);

      const slugify = (await import('@sindresorhus/slugify')).default;
      const sanitizedName = slugify(pkgName);

      const tgzPath = depsService.getWorkspaceDependencyPath({
        pkgName: sanitizedName,
        version: dep.version ?? WORKSPACE_PLACEHOLDER_VERSION,
      });
      resolutions[pkgName] = tgzPath;
      usedWorkspacePackages.add(pkgName);

      for (const [depName, _depVersion] of Object.entries(dep?.dependencies ?? {})) {
        if (!usedWorkspacePackages.has(depName) && workspaceMap.has(depName)) {
          queue.push(depName);
        }
      }
    }
  }

  return { resolutions, usedWorkspacePackages };
};

/**
 * Creates TGZ packages for workspace dependencies in the workspace-module directory
 */
export const packWorkspaceDependencies = async ({
  workspaceMap,
  usedWorkspacePackages,
  bundleOutputDir,
  logger,
}: {
  workspaceMap: Map<string, WorkspacePackageInfo>;
  bundleOutputDir: string;
  logger: IMastraLogger;
  usedWorkspacePackages: Set<string>;
}): Promise<void> => {
  const root = findWorkspacesRoot();
  if (!root) {
    throw new Error('Could not find workspace root');
  }

  const depsService = new DepsService(root.location);
  depsService.__setLogger(logger);

  // package all workspace dependencies
  if (usedWorkspacePackages.size > 0) {
    const slugify = (await import('@sindresorhus/slugify')).default;
    const workspaceDirPath = join(bundleOutputDir, 'workspace-module');
    await ensureDir(workspaceDirPath);

    logger.info('Packaging workspace dependencies', { count: usedWorkspacePackages.size });

    const batchSize = 5;
    const packages = Array.from(usedWorkspacePackages.values());
    const packageDirs = packages.flatMap(pkgName => {
      const location = workspaceMap.get(pkgName)?.location;
      return location ? [location] : [];
    });

    await withPlaceholderVersions(packageDirs, async () => {
      for (let i = 0; i < packages.length; i += batchSize) {
        const batch = packages.slice(i, i + batchSize);
        logger.info(
          `Packaging batch ${Math.floor(i / batchSize) + 1}/${Math.ceil(packages.length / batchSize)}: ${batch.join(', ')}`,
        );
        await Promise.all(
          batch.map(async pkgName => {
            const dep = workspaceMap.get(pkgName);
            const sanitizedName = slugify(pkgName);
            if (!dep) return;

            await depsService.pack({
              dir: dep.location,
              destination: workspaceDirPath,
              sanitizedName,
              version: dep.version ?? WORKSPACE_PLACEHOLDER_VERSION,
            });
          }),
        );
      }
    });

    logger.info('Successfully packaged workspace dependencies', { count: usedWorkspacePackages.size });
  }
};
