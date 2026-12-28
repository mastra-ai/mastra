import { isAbsolute, join, resolve } from 'node:path';
import { getDeployer } from '@mastra/deployer';
import {
  analyzeEntryProjectType,
  prepareFsAgentsEntry,
  writeFsAgentsEntry,
  mirrorFsAgentWorkspaces,
} from '@mastra/deployer/build';
import { checkMastraPeerDeps, logPeerDepWarnings } from '../../utils/check-peer-deps';
import { findMastraEntryFile } from '../../utils/find-mastra-entry';
import { createLogger } from '../../utils/logger';
import { getMastraPackages, writeMastraPackagesManifest } from '../../utils/mastra-packages';
import { computeSourceHash, writeBuildManifest } from '../../utils/source-hash';
import { BuildBundler } from './BuildBundler';
import { buildFactoryUI, copyFactorySkills } from './factory-ui-build';
import { guardAgainstLiveDevServer, prepareWithLiveDevGuard } from './guard-live-dev-server';

export async function build({
  dir,
  tools,
  root,
  studio,
  force,
  debug,
}: {
  dir?: string;
  tools?: string[];
  root?: string;
  studio?: boolean;
  force?: boolean;
  debug: boolean;
}) {
  const rootDir = resolve(root || process.cwd());
  const mastraDir = dir ? (isAbsolute(dir) ? dir : join(rootDir, dir)) : join(rootDir, 'src', 'mastra');
  const outputDirectory = join(rootDir, '.mastra');
  const logger = createLogger(debug);

  await guardAgainstLiveDevServer(outputDirectory, force);

  // Check for peer dependency version mismatches
  const mastraPackages = await getMastraPackages(rootDir);
  const peerDepMismatches = await checkMastraPeerDeps(mastraPackages, rootDir);
  logPeerDepWarnings(peerDepMismatches);

  // Ship the resolved package versions so the deployed server can report them.
  // Optional metadata: a failed write must not fail the build.
  const shipPackageVersions = () =>
    writeMastraPackagesManifest(join(outputDirectory, 'output'), mastraPackages).catch((error: unknown) => {
      logger.warn(
        `Could not write the package versions manifest: ${error instanceof Error ? error.message : String(error)}`,
      );
    });

  try {
    // Look for the user's mastra entry file. When it doesn't exist (fully
    // file-based project), prepareFsAgentsEntry auto-constructs a Mastra
    // instance from discovered primitives.
    const mastraEntryFile = findMastraEntryFile(mastraDir);

    // For Software Factory projects, copy the prebuilt SPA bundled with the CLI
    // into the public directory so copyPublic() can include it in the output.
    // Skip for synthetic file-routed entries (no real index.ts).
    let projectType: string | undefined;
    if (mastraEntryFile) {
      projectType = await analyzeEntryProjectType(mastraEntryFile);
      if (projectType === 'factory') {
        await buildFactoryUI(mastraDir, logger);
      }
    }

    // Discover fs-routed agents under agents/* and, if any exist, wrap the entry
    // so they are registered onto the user's mastra instance during the build.
    const fsAgents = await prepareFsAgentsEntry(mastraDir, mastraEntryFile, outputDirectory);
    const bundleEntryFile = fsAgents.entryFile;

    if (fsAgents.standalone) {
      logger.info('No index.ts found — auto-constructing Mastra instance from file-based primitives.');
    }

    const platformDeployer = mastraEntryFile ? await getDeployer(mastraEntryFile, outputDirectory) : undefined;

    if (!platformDeployer) {
      const deployer = new BuildBundler({ studio });
      deployer.__setLogger(logger);
      deployer.setConfigEntryFile(mastraEntryFile);

      // Use the bundler's getAllToolPaths method to prepare tools paths, plus
      // any tools defined under agents/*/tools for fs-routed agents.
      const discoveredTools = deployer.getAllToolPaths(mastraDir, [...(tools ?? []), ...fsAgents.toolPaths]);

      await prepareWithLiveDevGuard(outputDirectory, force, () => deployer.prepare(outputDirectory));
      // Write the fs-routed agents wrapper after prepare() empties the output
      // directory, so it survives for the bundler. No-op when none are found.
      await writeFsAgentsEntry(fsAgents);
      await deployer.bundle(bundleEntryFile, outputDirectory, {
        toolsPaths: discoveredTools,
        projectRoot: rootDir,
      });

      // Mirror authored `agents/<name>/workspace/**` seeds into the bundle so
      // fs-routed agents start with those files on disk.
      await mirrorFsAgentWorkspaces(mastraDir, join(outputDirectory, 'output'));
      if (projectType === 'factory') await copyFactorySkills(mastraDir, join(outputDirectory, 'output'), logger);
      await shipPackageVersions();

      // Write build manifest with source hash for staleness detection
      const sourceHash = await computeSourceHash(rootDir, mastraDir, projectType);
      await writeBuildManifest(outputDirectory, sourceHash);

      logger.info('Build successful, you can now deploy the .mastra/output directory to your target platform.');
      if (studio) {
        logger.info(
          'To start the server with studio, run: MASTRA_STUDIO_PATH=.mastra/output/studio node .mastra/output/index.mjs',
        );
      } else {
        logger.info('To start the server, run: node .mastra/output/index.mjs');
      }
      return;
    }

    logger.info('Deployer found, preparing deployer build...');

    platformDeployer.__setLogger(logger);
    platformDeployer.setConfigEntryFile?.(mastraEntryFile);

    const discoveredTools = platformDeployer.getAllToolPaths(mastraDir, [...(tools ?? []), ...fsAgents.toolPaths]);

    await prepareWithLiveDevGuard(outputDirectory, force, () => platformDeployer.prepare(outputDirectory));
    // Write the fs-routed agents wrapper after prepare() empties the output
    // directory, so it survives for the bundler. No-op when none are found.
    await writeFsAgentsEntry(fsAgents);
    await platformDeployer.bundle(bundleEntryFile, outputDirectory, {
      toolsPaths: discoveredTools,
      projectRoot: rootDir,
    });

    // Mirror authored `agents/<name>/workspace/**` seeds into the bundle so
    // fs-routed agents start with those files on disk.
    await mirrorFsAgentWorkspaces(mastraDir, join(outputDirectory, 'output'));
    if (projectType === 'factory') await copyFactorySkills(mastraDir, join(outputDirectory, 'output'), logger);
    await shipPackageVersions();

    // Write build manifest with source hash for staleness detection
    const sourceHash = await computeSourceHash(rootDir, mastraDir, projectType);
    await writeBuildManifest(outputDirectory, sourceHash);

    // Push-style deployers (e.g. sandbox deploys) opt in to deploying as part
    // of the build. Platform deployers deploy via their own tooling instead.
    if (platformDeployer.deployOnBuild) {
      await platformDeployer.deploy(outputDirectory);
      return;
    }

    logger.info('You can now deploy the .mastra/output directory to your target platform.');
  } catch (error) {
    // Structural check: @mastra/deployer throws its own bundled copy of MastraError, so `instanceof` would miss it.
    if (error instanceof Error && 'toJSONDetails' in error && typeof error.toJSONDetails === 'function') {
      const { message, ...details } = error.toJSONDetails();
      logger.error(message, details);
    } else if (error instanceof Error) {
      logger.error(`Mastra Build failed: ${error.message}`, { stack: error.stack });
    }
    process.exit(1);
  }
}
