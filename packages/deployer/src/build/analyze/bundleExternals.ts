import { existsSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { basename } from 'node:path/posix';
import { ErrorCategory, ErrorDomain, MastraBaseError } from '@internal/core/error';
import { optimizeLodashImports } from '@optimize-lodash/rollup-plugin';
import commonjs from '@rollup/plugin-commonjs';
import json from '@rollup/plugin-json';
import nodeResolve from '@rollup/plugin-node-resolve';
import virtual from '@rollup/plugin-virtual';
import * as resolve from 'resolve.exports';
import { rollup } from 'rollup';
import type { OutputChunk, OutputAsset, Plugin } from 'rollup';
import type { WorkspacePackageInfo } from '../../bundler/workspaceDependencies';
import { getPackageRootPath, getPackageInfo } from '../package-info';
import { esbuild } from '../plugins/esbuild';
import { esmShim } from '../plugins/esm-shim';
import { aliasHono } from '../plugins/hono-alias';
import { moduleAlias } from '../plugins/module-alias';
import { moduleResolveMap } from '../plugins/module-resolve-map';
import { nodeGypDetector } from '../plugins/node-gyp-detector';
import { protocolExternalResolver } from '../plugins/protocol-external-resolver';
import { subpathExternalsResolver } from '../plugins/subpath-externals-resolver';
import { tsConfigPaths } from '../plugins/tsconfig-paths';
import { aliasValidationRuntime } from '../plugins/validation-runtime-alias';
import type { DependencyMetadata } from '../types';
import {
  getCompiledDepCachePath,
  getNodeResolveOptions,
  getPackageName,
  isDependencyPartOfPackage,
  rollupSafeName,
  slash,
} from '../utils';
import type { BundlerPlatform } from '../utils';
import { DEPS_TO_IGNORE } from './constants';
import type { NormalizedExternals } from './externals';

// Rollup's default `sanitizeFileName` set, minus `+`. Entry names are relative, so there is no drive letter to keep.
// eslint-disable-next-line no-control-regex
const UNSAFE_FILE_NAME_CHARS = /[\u0000-\u001F"#$%&*,:;<=>?[\]^`{|}\u007F]/g;

const isOutside = (rootDir: string, dir: string) => {
  const relative = path.relative(rootDir, dir);
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
};

type VirtualDependency = {
  name: string;
  virtual: string;
};

function prepareEntryFileName(name: string, rootDir: string) {
  return rollupSafeName(name, rootDir);
}

/**
 * Creates virtual dependency modules for optimized bundling by generating virtual entry points for each dependency with their specific exports and handling workspace package path resolution.
 */
export function createVirtualDependencies(
  depsToOptimize: Map<string, DependencyMetadata>,
  {
    projectRoot,
    workspaceRoot,
    outputDir,
    bundlerOptions,
    transpiledPackageRoots = new Map(),
  }: {
    workspaceRoot: string | null;
    projectRoot: string;
    outputDir: string;
    bundlerOptions?: { isDev?: boolean; externalsPreset?: boolean };
    transpiledPackageRoots?: Map<string, string>;
  },
): {
  optimizedDependencyEntries: Map<string, VirtualDependency>;
  fileNameToDependencyMap: Map<string, string>;
} {
  const { isDev = false, externalsPreset = false } = bundlerOptions || {};
  const fileNameToDependencyMap = new Map<string, string>();
  const optimizedDependencyEntries = new Map<string, VirtualDependency>();
  const rootDir = workspaceRoot || projectRoot;

  for (const [dep, { exports }] of depsToOptimize.entries()) {
    // Use __ as separator to avoid conflicts with hyphens in package names
    // e.g., @inner/inner-tools -> @inner__inner-tools (preserves the hyphen)
    const fileName = dep.replaceAll('/', '__');
    const virtualFile: string[] = [];
    const exportStringBuilder = [];

    for (const local of exports) {
      if (local === '*') {
        virtualFile.push(`export * from '${dep}';`);
        continue;
      } else if (local === 'default') {
        exportStringBuilder.push('default');
      } else {
        exportStringBuilder.push(local);
      }
    }

    const chunks = [];
    if (exportStringBuilder.length) {
      chunks.push(`{ ${exportStringBuilder.join(', ')} }`);
    }
    if (chunks.length) {
      virtualFile.push(`export ${chunks.join(', ')} from '${dep}';`);
    }

    // Determine the entry name based on the complexity of exports
    let entryName = prepareEntryFileName(path.join(outputDir, fileName), rootDir);

    fileNameToDependencyMap.set(entryName, dep);
    optimizedDependencyEntries.set(dep, {
      name: entryName,
      virtual: virtualFile.join('\n'),
    });
  }

  // For workspace packages and listed transpilePackages, we still want the dependencies to be imported from the
  // original path, so their own (possibly non-hoisted) dependencies resolve.
  // We rewrite the path to the original folder inside node_modules/.cache
  if (isDev || externalsPreset) {
    for (const [dep, metadata] of depsToOptimize.entries()) {
      const rootPath = transpiledPackageRoots.get(dep) ?? metadata.rootPath;
      if (!rootPath) {
        continue;
      }

      if (transpiledPackageRoots.has(dep)) {
        // Rollup writes relative to rootDir, so a package linked from outside it without a link inside rootDir
        // stays in the output dir
        if (isOutside(rootDir, rootPath)) {
          continue;
        }
      } else if (!metadata.isWorkspace || !workspaceRoot) {
        continue;
      }

      const currentDepPath = optimizedDependencyEntries.get(dep);
      if (!currentDepPath) {
        continue;
      }

      const fileName = basename(currentDepPath.name);
      const entryName = prepareEntryFileName(getCompiledDepCachePath(rootPath, fileName), rootDir);

      fileNameToDependencyMap.set(entryName, dep);
      optimizedDependencyEntries.set(dep, {
        ...currentDepPath,
        name: entryName,
      });
    }
  }

  return { optimizedDependencyEntries, fileNameToDependencyMap };
}

/**
 * Rollup only writes below rootDir. A package linked from outside it (npm `file:`, pnpm `link:`) is still reachable
 * through its `node_modules` symlink, and Node follows that link back to the package, so its own dependencies resolve.
 * Look for the link from the project root up to rootDir. Dev analyzes with the workspace root as project root, so the
 * working directory is searched too.
 */
function getTranspiledPackageRoot(dep: string, rootPath: string, rootDir: string, projectRoot: string): string {
  const pkgName = getPackageName(dep);
  if (!pkgName || !isOutside(rootDir, rootPath)) {
    return rootPath;
  }

  const realRoot = realpathSync(rootPath);
  for (const start of [projectRoot, process.cwd()]) {
    for (let dir = path.resolve(start); !isOutside(rootDir, dir); dir = path.dirname(dir)) {
      const candidate = path.join(dir, 'node_modules', pkgName);
      if (existsSync(candidate) && realpathSync(candidate) === realRoot) {
        return slash(candidate);
      }

      if (dir === path.dirname(dir)) {
        break;
      }
    }
  }

  return rootPath;
}

/**
 * Configures and returns Rollup plugins for bundling external dependencies.
 * Sets up virtual modules, TypeScript compilation, CommonJS transformation, and workspace resolution.
 */
async function getInputPlugins(
  virtualDependencies: Map<string, { name: string; virtual: string }>,
  {
    transpilePackages,
    transpiledPackageRoots,
    workspaceMap,
    bundlerOptions,
    projectRoot,
    rootDir,
    externals,
    platform,
    alias,
  }: {
    transpilePackages: Set<string>;
    transpiledPackageRoots: Map<string, string>;
    workspaceMap: Map<string, WorkspacePackageInfo>;
    bundlerOptions: { noBundling: boolean };
    projectRoot: string;
    rootDir: string;
    externals: string[];
    platform: BundlerPlatform;
    alias: Record<string, string>;
  },
) {
  const transpilePackagesMap = new Map<string, string>();
  for (const pkg of transpilePackages) {
    const dir = await getPackageRootPath(pkg);

    if (dir) {
      transpilePackagesMap.set(pkg, slash(dir));
    } else {
      transpilePackagesMap.set(pkg, workspaceMap.get(pkg)?.location ?? pkg);
    }
  }

  return [
    virtual(
      Array.from(virtualDependencies.entries()).reduce<Record<string, string>>((acc, [dep, virtualDep]) => {
        acc[`#virtual-${dep}`] = virtualDep.virtual;
        return acc;
      }, {}),
    ),
    moduleAlias(alias, path.join(rootDir, 'package.json'), platform),
    tsConfigPaths({ cwd: projectRoot }),
    protocolExternalResolver(),
    subpathExternalsResolver(externals, workspaceMap),
    transpilePackagesMap.size
      ? esbuild({
          format: 'esm',
          include: [
            // Match files from transpilePackages by their actual directory paths
            // but exclude any nested node_modules
            ...[...transpilePackagesMap.values()].map(p => {
              if (path.isAbsolute(p)) {
                return new RegExp(`^${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/(?!.*node_modules).*$`);
              }
              return new RegExp(`\/${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/(?!.*node_modules).*$`);
            }),
            // Also match workspace packages resolved through node_modules symlinks
            // (common in pnpm workspaces). Match by package name in node_modules path.
            ...[...transpilePackagesMap.keys()].map(pkgName => {
              const escapedPkgName = pkgName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              return new RegExp(`/node_modules/${escapedPkgName}/(?!.*node_modules).*$`);
            }),
          ],
          // Disable the default /node_modules/ exclusion from rollup-plugin-esbuild.
          // In pnpm workspaces, nodeResolve resolves workspace packages through node_modules
          // symlinks, so the resolved paths contain "node_modules". Without this, workspace
          // package .ts files won't be transpiled even if they match the include patterns.
          exclude: [],
        })
      : null,
    bundlerOptions.noBundling
      ? ({
          name: 'alias-optimized-deps',
          async resolveId(id, importer, options) {
            if (!virtualDependencies.has(id)) {
              return null;
            }

            const info = virtualDependencies.get(id)!;
            // go from ./node_modules/.cache/index.js to ./pkg. Listed non-workspace packages have no
            // cache dir, so use the root they were resolved to.
            const packageRootPath =
              transpiledPackageRoots.get(id) ?? path.join(rootDir, path.dirname(path.dirname(path.dirname(info.name))));
            const pkgJsonBuffer = await readFile(path.join(packageRootPath, 'package.json'), 'utf-8');
            const pkgJson = JSON.parse(pkgJsonBuffer);
            if (!pkgJson) {
              return null;
            }

            // Take the subpath from the import specifier: with an npm alias it differs from the manifest name
            const subpath = `.${id.slice((getPackageName(id) ?? id).length)}`;
            let resolvedPath: string | undefined = resolve.exports(pkgJson, subpath)?.[0];
            if (!resolvedPath) {
              // Without an exports map only the bare package name maps to `main`
              resolvedPath = subpath === '.' ? (pkgJson.main ?? 'index.js') : subpath;
            }

            const resolved = await this.resolve(path.posix.join(packageRootPath, resolvedPath!), importer, options);
            return resolved;
          },
        } satisfies Plugin)
      : null,
    optimizeLodashImports({
      include: '**/*.{js,ts,mjs,cjs}',
      // v6 rewrites lodash.<method> imports to lodash/<method>, which breaks projects that don't install lodash.
      optimizeModularizedImports: false,
    }),
    commonjs({
      strictRequires: 'strict',
      transformMixedEsModules: true,
      ignoreTryCatch: false,
    }),
    bundlerOptions.noBundling
      ? null
      : nodeResolve({
          ...getNodeResolveOptions(platform),
          rootDir: projectRoot,
          modulePaths: [path.join(rootDir, 'node_modules')],
        }),
    bundlerOptions.noBundling ? esmShim() : null,
    // hono is imported from deployer, so we need to resolve from here instead of the project root
    aliasHono(),
    aliasValidationRuntime(),
    json(),
    nodeGypDetector(),
    moduleResolveMap(externals, rootDir),
    {
      name: 'not-found-resolver',
      resolveId: {
        order: 'post',
        async handler(id, importer) {
          if (!importer) {
            return null;
          }

          if (!id.endsWith('.node')) {
            return null;
          }

          const pkgInfo = await getPackageInfo(importer);
          const packageName = pkgInfo?.packageJson?.name || id;
          throw new MastraBaseError({
            id: 'DEPLOYER_BUNDLE_EXTERNALS_MISSING_NATIVE_BUILD',
            domain: ErrorDomain.DEPLOYER,
            category: ErrorCategory.USER,
            details: {
              importFile: importer,
              packageName,
            },
            text: `We found a possible binary dependency in your bundle. ${id} was not found when imported at ${importer}.

Please consider adding \`${packageName}\` to your externals, or updating this import to not end with ".node".

export const mastra = new Mastra({
  bundler: {
    externals: ["${packageName}"],
  }
})`,
          });
        },
      },
    } satisfies Plugin,
  ].filter(Boolean);
}

/**
 * Executes the Rollup build process for virtual dependencies using configured plugins.
 * Bundles all virtual dependency modules into optimized ESM files with proper external handling.
 */
async function buildExternalDependencies(
  virtualDependencies: Map<string, VirtualDependency>,
  {
    externals,
    packagesToTranspile,
    transpiledPackageRoots,
    workspaceMap,
    projectRoot,
    rootDir,
    outputDir,
    bundlerOptions,
    platform,
    alias,
  }: {
    externals: string[];
    packagesToTranspile: Set<string>;
    transpiledPackageRoots: Map<string, string>;
    workspaceMap: Map<string, WorkspacePackageInfo>;
    projectRoot: string;
    rootDir: string;
    outputDir: string;
    bundlerOptions: {
      isDev: boolean;
      externalsPreset: boolean;
    };
    platform: BundlerPlatform;
    alias: Record<string, string>;
  },
) {
  /**
   * If there are no virtual dependencies to bundle, return an empty array to avoid Rollup errors.
   */
  if (virtualDependencies.size === 0) {
    return [] as unknown as [OutputChunk, ...(OutputAsset | OutputChunk)[]];
  }

  const noBundling = bundlerOptions.isDev || bundlerOptions.externalsPreset;

  const plugins = await getInputPlugins(virtualDependencies, {
    transpilePackages: packagesToTranspile,
    transpiledPackageRoots,
    workspaceMap,
    bundlerOptions: {
      noBundling,
    },
    projectRoot,
    rootDir,
    externals,
    platform,
    alias,
  });

  const aliasSources = new Set(Object.keys(alias));
  const rollupExternals = externals.filter(external => !aliasSources.has(external));

  const bundler = await rollup({
    logLevel: process.env.MASTRA_BUNDLER_DEBUG === 'true' ? 'debug' : 'silent',
    input: Array.from(virtualDependencies.entries()).reduce<Record<string, string>>((acc, [dep, virtualDep]) => {
      acc[virtualDep.name] = `#virtual-${dep}`;
      return acc;
    }, {}),
    external: rollupExternals,
    treeshake: noBundling ? false : 'safest',
    plugins,
  });

  const outputDirRelative = prepareEntryFileName(outputDir, rootDir);

  // [package root (where `node_modules/.cache` lives), path prefix of its modules in rollup's module ids]
  const packageLocations: [string, string][] = [];
  for (const pkgInfo of workspaceMap.values()) {
    // Trailing slash matches on a directory boundary, so `packages/shared` cannot claim `packages/shared-db` modules
    packageLocations.push([pkgInfo.location, `${slash(pkgInfo.location)}/`]);
  }
  for (const pkgRoot of new Set(transpiledPackageRoots.values())) {
    // Same rule as createVirtualDependencies: packages outside rootDir keep their files in the output dir
    if (!isOutside(rootDir, pkgRoot)) {
      // Modules are reached through the node_modules link in dev and through the real path in build
      packageLocations.push([pkgRoot, `${slash(pkgRoot)}/`], [pkgRoot, `${slash(realpathSync(pkgRoot))}/`]);
    }
  }
  // Longest prefix first, so a transpiled package nested in a workspace's node_modules owns its own chunks
  packageLocations.sort((a, b) => b[1].length - a[1].length);

  const { output } = await bundler.write({
    format: 'esm',
    dir: rootDir,
    entryFileNames: '[name].mjs',
    // used to get the filename of the actual error
    sourcemap: true,
    /**
     * Rollup creates chunks for common dependencies, but these chunks are by default written to the root directory instead of respecting the entryFileNames structure.
     * So we want to write them to the `.mastra/output` folder as well.
     */
    chunkFileNames: chunkInfo => {
      /**
       * This whole bunch of logic directly below is for the edge case shown in the e2e-tests/monorepo with "tinyrainbow" package. It's used in multiple places in the package and as such Rollup creates a shared chunk for it. During 'mastra dev' / with externals: true, we don't want that chunk to show up in the '.mastra/output' folder (outputDirRelative) but inside <pkg>/node_modules/.cache instead.
       * We only care about this for the "noBundling" case!
       */
      if (noBundling) {
        const importedFromPackages = new Set<string>();

        for (const moduleId of chunkInfo.moduleIds) {
          const normalized = slash(moduleId);
          for (const [pkgRoot, location] of packageLocations) {
            if (normalized.startsWith(location)) {
              importedFromPackages.add(pkgRoot);
              break;
            }
          }
        }

        // A chunk spanning multiple packages has no single owning cache dir, so it falls through to the output dir.
        if (importedFromPackages.size === 1) {
          const [pkgRoot] = importedFromPackages;
          return prepareEntryFileName(getCompiledDepCachePath(pkgRoot!, '[name].mjs'), rootDir);
        }
      }

      return `${outputDirRelative}/[name].mjs`;
    },
    assetFileNames: `${outputDirRelative}/[name][extname]`,
    // Rollup's default also replaces `+`, which pnpm uses in `node_modules/.pnpm` paths (`@scope+pkg@1.0.0`), and
    // would write transpiled packages' `node_modules/.cache` files to a sibling directory that doesn't exist.
    sanitizeFileName: name => name.replace(UNSAFE_FILE_NAME_CHARS, '_'),
    hoistTransitiveImports: false,
  });

  await bundler.close();

  return output;
}

/**
 * Recursively searches through Rollup output chunks to find which module imports a specific external dependency.
 * Used to build the module resolution map for proper external dependency tracking.
 */
function findExternalImporter(
  module: OutputChunk,
  external: string,
  allOutputs: OutputChunk[],
  visited = new Set<string>(),
): OutputChunk | null {
  if (visited.has(module.fileName)) {
    return null;
  }

  visited.add(module.fileName);
  const capturedFiles = new Set<string>();

  for (const id of [...module.imports, ...module.dynamicImports]) {
    if (isDependencyPartOfPackage(id, external)) {
      return module;
    } else if (id.endsWith('.mjs')) {
      capturedFiles.add(id);
    }
  }

  for (const file of capturedFiles) {
    const nextModule = allOutputs.find(o => o.fileName === file);
    if (nextModule) {
      const importer = findExternalImporter(nextModule, external, allOutputs, visited);

      if (importer) {
        return importer;
      }
    }
  }

  return null;
}

/**
 * Bundles vendor dependencies identified in the analysis step.
 * Creates virtual modules for each dependency and bundles them using rollup.
 *
 * @param depsToOptimize - Map of dependencies to optimize with their metadata (exported bindings, rootPath, isWorkspace)
 * @param outputDir - Directory where bundled files will be written
 * @param logger - Logger instance for debugging
 * @returns Object containing bundle output and reference map for validation
 */
export async function bundleExternals(
  depsToOptimize: Map<string, DependencyMetadata>,
  outputDir: string,
  options: {
    bundlerOptions: NormalizedExternals & {
      isDev?: boolean;
      transpilePackages?: string[];
      alias?: Record<string, string>;
    };
    projectRoot?: string;
    workspaceRoot?: string;
    workspaceMap?: Map<string, WorkspacePackageInfo>;
    platform?: BundlerPlatform;
  },
) {
  const {
    workspaceRoot = null,
    workspaceMap = new Map(),
    projectRoot = outputDir,
    bundlerOptions,
    platform = 'node',
  } = options;
  const { externalsPreset, mergedExternals, transpilePackages = [], isDev = false, alias = {} } = bundlerOptions;

  const rootDir = workspaceRoot || projectRoot;
  const workspacePackagesNames = Array.from(workspaceMap.keys());
  const packagesToTranspile = new Set([...transpilePackages, ...workspacePackagesNames]);

  // Non-workspace dependencies the user listed in `transpilePackages`. They are bundled even when
  // every other non-workspace dependency stays external (`externals: true`, `mastra dev`), since Node
  // can't load the TypeScript they ship from node_modules (#19380).
  const transpiledPackageRoots = new Map<string, string>();
  for (const [dep, metadata] of depsToOptimize.entries()) {
    if (
      !metadata.isWorkspace &&
      metadata.rootPath &&
      transpilePackages.some(pkg => isDependencyPartOfPackage(dep, pkg))
    ) {
      transpiledPackageRoots.set(dep, getTranspiledPackageRoot(dep, metadata.rootPath, rootDir, projectRoot));
    }
  }

  /**
   * When externals: true, we need to extract non-workspace deps from depsToOptimize
   * and add them directly to usedExternals instead of bundling them.
   */
  const extractedExternals = new Map<string, string>();
  if (externalsPreset) {
    for (const [dep, metadata] of depsToOptimize.entries()) {
      if (!metadata.isWorkspace && !transpiledPackageRoots.has(dep)) {
        // Add to extracted externals - use rootPath or fallback to package name
        extractedExternals.set(dep, metadata.rootPath ?? dep);
        // Remove from depsToOptimize so it won't be bundled
        depsToOptimize.delete(dep);
      }
    }
  }

  const { optimizedDependencyEntries, fileNameToDependencyMap } = createVirtualDependencies(depsToOptimize, {
    workspaceRoot,
    outputDir,
    projectRoot,
    bundlerOptions: {
      isDev,
      externalsPreset,
    },
    transpiledPackageRoots,
  });

  const output = await buildExternalDependencies(optimizedDependencyEntries, {
    externals: mergedExternals,
    packagesToTranspile,
    transpiledPackageRoots,
    workspaceMap,
    projectRoot,
    rootDir,
    outputDir,
    bundlerOptions: {
      isDev,
      externalsPreset,
    },
    platform,
    alias,
  });

  const moduleResolveMap = new Map<string, Map<string, string>>();
  const filteredChunks = output.filter(o => o.type === 'chunk');

  for (const o of filteredChunks.filter(o => o.isEntry || o.isDynamicEntry)) {
    for (const external of mergedExternals) {
      if (DEPS_TO_IGNORE.includes(external)) {
        continue;
      }

      const importer = findExternalImporter(o, external, filteredChunks);

      if (importer) {
        const fullPath = path.join(workspaceRoot || projectRoot, importer.fileName);
        let innerMap = moduleResolveMap.get(fullPath);

        if (!innerMap) {
          innerMap = new Map<string, string>();
          moduleResolveMap.set(fullPath, innerMap);
        }

        if (importer.moduleIds.length) {
          innerMap.set(
            external,
            importer.moduleIds[importer.moduleIds.length - 1]?.startsWith('\x00virtual:#virtual')
              ? importer.moduleIds[importer.moduleIds.length - 2]!
              : importer.moduleIds[importer.moduleIds.length - 1]!,
          );
        }
      }
    }
  }

  /**
   * Convert moduleResolveMap to a plain object with prototype-less objects
   */
  const usedExternals = Object.create(null) as Record<string, Record<string, string>>;
  for (const [fullPath, innerMap] of moduleResolveMap) {
    const innerObj = Object.create(null) as Record<string, string>;
    for (const [external, value] of innerMap) {
      innerObj[external] = value;
    }
    usedExternals[fullPath] = innerObj;
  }

  /**
   * When externals: true, add the extracted non-workspace deps to usedExternals
   * using a synthetic entry path to track them.
   */
  if (extractedExternals.size > 0) {
    const syntheticPath = path.join(workspaceRoot || projectRoot, '__externals__');
    const externalsObj = Object.create(null) as Record<string, string>;
    for (const [dep, rootPath] of extractedExternals) {
      externalsObj[dep] = rootPath;
    }
    usedExternals[syntheticPath] = externalsObj;
  }

  return { output, fileNameToDependencyMap, usedExternals };
}
