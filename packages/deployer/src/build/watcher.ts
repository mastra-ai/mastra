import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, posix, resolve } from 'node:path';
import { noopLogger } from '@internal/core/logger';
import * as pkg from 'empathic/package';
import { parseTsconfig } from 'get-tsconfig';
import type { InputOptions, OutputOptions, Plugin } from 'rollup';
import { watch } from 'rollup';
import { getWorkspaceInformation } from '../bundler/workspaceDependencies';
import { analyzeBundle } from './analyze';
import { getInputOptions as getBundlerInputOptions } from './bundler';
import { aliasHono } from './plugins/hono-alias';
import { nodeModulesExtensionResolver } from './plugins/node-modules-extension-resolver';
import { tsConfigPaths } from './plugins/tsconfig-paths';
import { aliasValidationRuntime } from './plugins/validation-runtime-alias';
import { workspaceDepsWatcher } from './plugins/workspace-deps-watcher';
import type { BundlerOptions } from './types';
import { getPackageName, isDependencyPartOfPackage, slash } from './utils';
import type { BundlerPlatform } from './utils';

function sharesCore(outputDir: string, entries: string[]) {
  try {
    // Node resolution cannot see the path mappings used by the dev Rollup plugin.
    const checked = new Set<string>();
    for (const entry of entries) {
      if (entry.includes('\n') || !existsSync(entry)) continue;
      for (let dir = dirname(resolve(entry)); dir !== dirname(dir) && !checked.has(dir); dir = dirname(dir)) {
        checked.add(dir);
        for (const name of ['tsconfig.json', 'tsconfig.base.json']) {
          const config = resolve(dir, name);
          if (!existsSync(config)) continue;
          const paths = parseTsconfig(config).compilerOptions?.paths ?? {};
          for (const pattern of Object.keys(paths)) {
            const [prefix = ''] = pattern.split('*');
            if ('@mastra/core'.startsWith(prefix) || prefix.startsWith('@mastra/core/')) return false;
          }
        }
      }
    }
    const app = createRequire(resolve(outputDir, 'index.mjs'));
    const server = createRequire(import.meta.resolve('@mastra/deployer/server'));
    const adapter = createRequire(server.resolve('@mastra/server/server-adapter'));
    const core = app.resolve('@mastra/core/request-context');
    return [server, adapter].every(origin => origin.resolve('@mastra/core/request-context') === core);
  } catch {
    // A global CLI may have a missing peer. Keep resolving core through the app bundle.
    return false;
  }
}

export async function getInputOptions(
  entryFile: string,
  platform: BundlerPlatform,
  env?: Record<string, string>,
  {
    sourcemap = false,
    transpilePackages: transpilePackagesOption,
    bundlerOptions: bundlerOptionsInput = {
      enableSourcemap: false,
      // `mastra dev` never minifies — readable output matters more than size here.
      enableMinify: false,
      enableEsmShim: true,
      externals: true,
    },
    analysisEntries = [entryFile],
    devServerOutputDir,
    outputDir: outputDirOption,
    configEntryFile,
  }: {
    sourcemap?: boolean;
    /** User `bundler.transpilePackages`: non-workspace packages to transpile instead of leaving external */
    transpilePackages?: string[];
    bundlerOptions?: BundlerOptions;
    analysisEntries?: string[];
    devServerOutputDir?: string;
    outputDir?: string;
    /** File holding `new Mastra({...})`, when `entryFile` is a generated wrapper that imports it */
    configEntryFile?: string;
  } = {},
) {
  const transpilePackages = transpilePackagesOption ?? bundlerOptionsInput.transpilePackages ?? [];
  const bundlerOptions: BundlerOptions = { ...bundlerOptionsInput, transpilePackages };
  const closestPkgJson = pkg.up({ cwd: dirname(entryFile) });
  const projectRoot = closestPkgJson ? dirname(slash(closestPkgJson)) : slash(process.cwd());
  const { workspaceMap, workspaceRoot } = await getWorkspaceInformation({ mastraEntryFile: entryFile });

  const outputDir = outputDirOption ? slash(outputDirOption) : posix.join(process.cwd(), '.mastra', '.build');

  // Workspace and transpiled modules can load from the dev cache instead of node_modules.
  const externalServer =
    !!devServerOutputDir &&
    platform === 'node' &&
    !workspaceMap.has('@mastra/core') &&
    !transpilePackages.length &&
    sharesCore(devServerOutputDir, [configEntryFile ?? entryFile, ...analysisEntries]);
  if (devServerOutputDir && !externalServer) {
    analysisEntries = [...analysisEntries, `export { createNodeServer, getToolExports } from '#server';`];
  }

  const analyzeEntryResult = await analyzeBundle(
    analysisEntries,
    entryFile,
    {
      outputDir,
      projectRoot: workspaceRoot || process.cwd(),
      platform,
      isDev: true,
      bundlerOptions,
      env,
      configEntryFile,
    },
    noopLogger,
  );

  const deps = /* @__PURE__ */ new Map();
  for (const [dep, metadata] of analyzeEntryResult.dependencies.entries()) {
    const pkgName = getPackageName(dep);
    if (pkgName && (workspaceMap.has(pkgName) || transpilePackages.some(p => isDependencyPartOfPackage(dep, p)))) {
      deps.set(dep, metadata);
    }
  }

  const inputOptions = await getBundlerInputOptions(
    entryFile,
    {
      dependencies: deps,
      externalDependencies: new Map(),
      workspaceMap,
    },
    platform,
    env,
    {
      sourcemap,
      isDev: true,
      externalServer,
      workspaceRoot,
      projectRoot,
      externalsPreset: bundlerOptions?.externals === true,
      configEntryFile,
    },
  );

  if (Array.isArray(inputOptions.plugins)) {
    // filter out node-resolve plugin so all node_modules are external
    // and tsconfig-paths plugin as we are injection a custom one
    const plugins = [] as Plugin[];
    inputOptions.plugins.forEach(plugin => {
      if ((plugin as Plugin | undefined)?.name === 'node-resolve') {
        return;
      }

      if ((plugin as Plugin | undefined)?.name === 'tsconfig-paths') {
        plugins.push(
          tsConfigPaths({
            localResolve: true,
          }),
        );
        return;
      }

      plugins.push(plugin as Plugin);
    });

    inputOptions.plugins = plugins;
    inputOptions.plugins.push(aliasHono());
    inputOptions.plugins.push(aliasValidationRuntime());
    // fixes imports like lodash/fp/get
    inputOptions.plugins.push(nodeModulesExtensionResolver());

    const depsToOptimize = analyzeEntryResult.depsToOptimize;
    const resolvedWorkspaceRoot = analyzeEntryResult.workspaceRoot || workspaceRoot;
    if (depsToOptimize?.size && resolvedWorkspaceRoot) {
      inputOptions.plugins.push(
        workspaceDepsWatcher({
          depsToOptimize,
          optimizedDependencyFiles: deps,
          workspaceMap,
          workspaceRoot: resolvedWorkspaceRoot,
          outputDir: analyzeEntryResult.outputDir || outputDir,
          platform,
          bundlerOptions,
        }),
      );
    }
  }

  return inputOptions;
}

export async function createWatcher(inputOptions: InputOptions, outputOptions: OutputOptions) {
  const watcher = await watch({
    ...inputOptions,
    output: {
      ...outputOptions,
      format: 'esm',
      entryFileNames: '[name].mjs',
      chunkFileNames: '[name].mjs',
    },
  });

  return watcher;
}
