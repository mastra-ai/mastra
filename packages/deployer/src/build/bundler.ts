import { realpathSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { optimizeLodashImports } from '@optimize-lodash/rollup-plugin';
import commonjs from '@rollup/plugin-commonjs';
import json from '@rollup/plugin-json';
import nodeResolve from '@rollup/plugin-node-resolve';
import { rollup } from 'rollup';
import type { InputOptions, OutputOptions, Plugin } from 'rollup';
import { minify as esbuildMinify } from 'rollup-plugin-esbuild';
import type { WorkspacePackageInfo } from '../bundler/workspaceDependencies';
import { esbuild } from './plugins/esbuild';
import { esmShim } from './plugins/esm-shim';
import { localStorageDetector } from './plugins/local-storage-detector';
import { moduleAlias } from './plugins/module-alias';
import { nodeModulesExtensionResolver } from './plugins/node-modules-extension-resolver';
import { protocolExternalResolver } from './plugins/protocol-external-resolver';
import { removeDeployer } from './plugins/remove-deployer';
import { subpathExternalsResolver } from './plugins/subpath-externals-resolver';
import { tsConfigPaths } from './plugins/tsconfig-paths';
import type { ExternalDependencyInfo } from './types';
import { getPackageName, getNodeResolveOptions, slash } from './utils';
import type { BundlerPlatform } from './utils';

export function mastraInternalAliasPlugin(entryFile: string, externalServer = false): Plugin {
  const normalizedEntryFile = slash(entryFile);

  return {
    name: 'mastra-internal-alias',
    resolveId: {
      order: 'pre',
      handler(id) {
        if (id === '#server') {
          const serverUrl = import.meta.resolve('@mastra/deployer/server');
          return externalServer ? { id: serverUrl, external: true } : slash(fileURLToPath(serverUrl));
        }

        if (id === '#server/shutdown') {
          return slash(fileURLToPath(import.meta.resolve('@mastra/deployer/server/shutdown')));
        }

        if (id.startsWith('@mastra/server/')) {
          return fileURLToPath(import.meta.resolve(id));
        }

        if (id === '#mastra') {
          return normalizedEntryFile;
        }
      },
    },
  } satisfies Plugin;
}

export function mastraToolsAliasPlugin(): Plugin {
  return {
    name: 'tools-rewriter',
    resolveId(id: string) {
      if (id === '#tools') {
        return {
          id: './tools.mjs',
          external: true,
        };
      }
    },
  };
}

function isProjectFile(id: string, roots: string[]): boolean {
  const path = id.startsWith('file:') ? fileURLToPath(id) : id;
  if (!isAbsolute(path) || path.includes('\0')) return false;
  return roots.some(root => {
    const rel = relative(root, path);
    const segments = rel.split(/[\\/]/);
    // `.mastra` holds optimized dependency modules (`.mastra/.build`), not project source.
    return (
      !rel.startsWith('..') && !isAbsolute(rel) && !segments.includes('node_modules') && !segments.includes('.mastra')
    );
  });
}

export async function getInputOptions(
  entryFile: string,
  analyzedBundleInfo: {
    dependencies: Map<string, string>;
    externalDependencies: Map<string, ExternalDependencyInfo>;
    workspaceMap: Map<string, WorkspacePackageInfo>;
    projectType?: string;
  },
  platform: BundlerPlatform,
  env: Record<string, string> = { 'process.env.NODE_ENV': JSON.stringify('production') },
  {
    sourcemap = false,
    minify = false,
    isDev = false,
    externalServer = false,
    projectRoot,
    workspaceRoot = undefined,
    enableEsmShim = true,
    externalsPreset = false,
    explicitExternals = [],
    alias = {},
    configEntryFile = entryFile,
  }: {
    sourcemap?: boolean;
    minify?: boolean;
    isDev?: boolean;
    externalServer?: boolean;
    workspaceRoot?: string;
    projectRoot: string;
    enableEsmShim?: boolean;
    externalsPreset?: boolean;
    explicitExternals?: string[];
    alias?: Record<string, string>;
    /** File holding `new Mastra({...})`, when `entryFile` is a generated wrapper that imports it */
    configEntryFile?: string;
  },
): Promise<InputOptions> {
  const nodeResolvePlugin = nodeResolve({
    ...getNodeResolveOptions(platform),
    rootDir: projectRoot,
    modulePaths: workspaceRoot ? [join(workspaceRoot, 'node_modules')] : [],
  });

  const externalsCopy = new Set<string>(analyzedBundleInfo.externalDependencies.keys());
  const externals = externalsPreset ? explicitExternals : Array.from(externalsCopy);
  const aliasSources = new Set(Object.keys(alias));
  const rollupExternals = externals.filter(external => !aliasSources.has(external));

  // Module ids are real paths; the root may sit behind a symlink (macOS /var -> /private/var).
  const sourceRoot = workspaceRoot || projectRoot;
  const sourceRoots = [sourceRoot, realpathSync(sourceRoot)];

  return {
    logLevel: process.env.MASTRA_BUNDLER_DEBUG === 'true' ? 'debug' : 'silent',
    treeshake: {
      preset: 'smallest',
      // `smallest` assumes no module has side effects, which drops the user's
      // own side-effect imports (`import './setup'`). Keep them for project files.
      moduleSideEffects: (id, external) => !external && isProjectFile(id, sourceRoots),
    },
    preserveSymlinks: true,
    external: externalsPreset ? [] : rollupExternals,
    plugins: [
      protocolExternalResolver(),
      moduleAlias(alias, entryFile, platform),
      subpathExternalsResolver(externals, analyzedBundleInfo.workspaceMap),
      {
        name: 'alias-optimized-deps',
        resolveId(id: string) {
          if (!analyzedBundleInfo.dependencies.has(id)) {
            return null;
          }

          const filename = analyzedBundleInfo.dependencies.get(id)!;
          const absolutePath = join(workspaceRoot || projectRoot, filename);

          // During `mastra dev` we want to keep deps as external
          if (isDev) {
            return {
              id: process.platform === 'win32' ? pathToFileURL(absolutePath).href : absolutePath,
              external: true,
            };
          }

          // For production builds return the absolute path as-is so Rollup can handle itself
          return {
            id: absolutePath,
            external: false,
          };
        },
      } satisfies Plugin,
      mastraInternalAliasPlugin(entryFile, externalServer && isDev && platform === 'node'),
      tsConfigPaths({ cwd: projectRoot }),
      mastraToolsAliasPlugin(),
      esbuild({
        platform,
        define: env,
      }),
      optimizeLodashImports({
        include: '**/*.{js,ts,mjs,cjs}',
        // v6 rewrites lodash.<method> imports to lodash/<method>, which breaks projects that don't install lodash.
        optimizeModularizedImports: false,
      }),
      commonjs({
        extensions: ['.js', '.ts', '.cjs'],
        transformMixedEsModules: true,
        esmExternals(id) {
          return externals.includes(id);
        },
      }),
      enableEsmShim ? esmShim() : undefined,
      externalsPreset ? nodeModulesExtensionResolver() : nodeResolvePlugin,
      // for debugging
      // {
      //   name: 'logger',
      //   //@ts-expect-error
      //   resolveId(id, ...args) {
      //     console.log({ id, args });
      //   },
      //   // @ts-expect-error
      // transform(code, id) {
      //   if (code.includes('class Duplexify ')) {
      //     console.log({ duplex: id });
      //   }
      // },
      // },
      json(),
      localStorageDetector(workspaceRoot || projectRoot),
      removeDeployer(configEntryFile, { sourcemap }),
      // treeshake unused imports
      esbuild({
        include: configEntryFile,
        platform,
      }),
      // Runs at renderChunk, so the emitted chunks are minified as a whole rather
      // than module by module. Last in the list so nothing transforms after it.
      // `sourceMap` follows the build's own setting: the plugin defaults it to true,
      // which would build a map Rollup then discards on a non-sourcemap build.
      minify ? esbuildMinify({ target: 'node20', sourceMap: sourcemap }) : null,
    ].filter(Boolean),
  } satisfies InputOptions;
}

export async function createBundler(
  inputOptions: InputOptions,
  outputOptions: Partial<OutputOptions> & { dir: string },
) {
  const bundler = await rollup(inputOptions);

  return {
    write: () => {
      return bundler.write({
        ...outputOptions,
        format: 'esm',
        entryFileNames: '[name].mjs',
        chunkFileNames: '[name].mjs',
      });
    },
    close: () => {
      return bundler.close();
    },
  };
}

/**
 * Checks whether a Rollup warning is an UNRESOLVED_IMPORT for a workspace package.
 * Returns the original import specifier if it's a workspace package that leaked
 * through, or undefined if it's not.
 */
export function getUnresolvedWorkspaceImport(
  warning: { code: string; source?: string; id?: string },
  workspaceMap: Map<string, WorkspacePackageInfo>,
): string | undefined {
  if (warning.code !== 'UNRESOLVED_IMPORT') {
    return undefined;
  }

  const src = warning.source ?? warning.id ?? '';
  if (!src) {
    return undefined;
  }

  const pkgName = getPackageName(src);
  if (pkgName && workspaceMap.has(pkgName)) {
    return src;
  }

  return undefined;
}
