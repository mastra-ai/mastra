import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { PackageManager } from '../../utils/package-manager';
import { resolveMastraPackageVersions } from './version-resolver';

export const EMPTY_TSCONFIG = {
  compilerOptions: {
    target: 'ES2022',
    module: 'ES2022',
    moduleResolution: 'bundler',
    esModuleInterop: true,
    forceConsistentCasingInFileNames: true,
    strict: true,
    skipLibCheck: true,
    types: ['node'],
    noEmit: true,
    outDir: 'dist',
  },
  include: ['src/**/*'],
};

export const EMPTY_GITIGNORE = `node_modules
dist
.mastra
.env
.env.*
!.env.example
*.db
*.db-*
*.duckdb
*.duckdb.wal
`;

export const PNPM_WORKSPACE = `packages:
  - '.'
minimumReleaseAgeExclude:
  - mastra
  - "@mastra/*"
allowBuilds:
  bufferutil: true
  esbuild: true
  protobufjs: true
  sharp: true
  utf-8-validate: true
`;

// Coding agents look for AGENTS.md, but tend to write Mastra code from memory.
// Point them at the skill or the docs bundled with the installed packages
// instead of repeating that content here, so it only lives in one place.
export const AGENTS_MD = `# AGENTS.md

This is a [Mastra](https://mastra.ai) project.

Mastra's APIs and the model IDs it supports change often. Don't write Mastra code or pick model IDs from memory: check them first.

1. Read the Mastra skill in this project's skills directory first, e.g. \`.agents/skills/mastra/SKILL.md\` or \`.claude/skills/mastra/SKILL.md\`.
2. If no Mastra skill is installed, use the docs bundled with the installed packages:
   - \`node_modules/@mastra/core/dist/docs/\`: start with its \`SKILL.md\`.
   - \`node_modules/@mastra/<package>/dist/docs/\` for every other \`@mastra/*\` package.
`;

/**
 * Writes AGENTS.md into the project root. A template's own AGENTS.md (or a
 * symlink in its place) is never overwritten.
 */
export async function writeAgentsMd(projectPath: string): Promise<boolean> {
  try {
    await fs.writeFile(path.join(projectPath, 'AGENTS.md'), AGENTS_MD, { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

const PREVIEW_REGISTRY_PREFIX = 'https://us-central1-npm.pkg.dev/mastra-cloud/';

export function getConfiguredRegistry(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return (
    env.pnpm_config_registry ||
    env.PNPM_CONFIG_REGISTRY ||
    env.npm_config_registry ||
    env.NPM_CONFIG_REGISTRY ||
    undefined
  );
}

/**
 * Snapshot builds live only on Mastra's Google Artifact Registry. When create
 * runs with `pnpm_config_registry` or `npm_config_registry` pointing there,
 * persist it in the project's `.npmrc` so later installs still find those
 * versions. Any other registry is left alone so a user's private mirror never
 * ends up in a committed file.
 */
export async function writePreviewRegistryConfig(
  projectPath: string,
  registry = getConfiguredRegistry(),
): Promise<boolean> {
  if (!registry?.startsWith(PREVIEW_REGISTRY_PREFIX)) return false;

  const npmrcPath = path.join(projectPath, '.npmrc');
  // A template's .npmrc could be a symlink to a file outside the project.
  // Never follow one: refuse anything but a regular file, and open with
  // O_NOFOLLOW in case it is swapped after the check.
  const stat = await fs.lstat(npmrcPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (stat && !stat.isFile()) {
    throw new Error(`Not adding the preview registry to ${npmrcPath}: it is not a regular file.`);
  }
  const { O_CREAT, O_NOFOLLOW = 0, O_RDONLY, O_TRUNC, O_WRONLY } = fsSync.constants;
  let existing = '';
  try {
    existing = await fs.readFile(npmrcPath, { encoding: 'utf8', flag: O_RDONLY | O_NOFOLLOW });
  } catch (error) {
    // Only a missing file is safe to create; rewriting one we couldn't read would drop its settings.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const separator = existing && !existing.endsWith('\n') ? '\n' : '';
  await fs.writeFile(npmrcPath, `${existing}${separator}registry=${registry}\n`, {
    encoding: 'utf8',
    flag: O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW,
  });
  return true;
}

export interface OwnedStagingDirectory {
  rootPath: string;
  projectPath: string;
}

export async function createOwnedStagingDirectory(
  invocationCwd: string,
  projectName: string,
): Promise<OwnedStagingDirectory> {
  const rootPath = await fs.mkdtemp(path.join(invocationCwd, `.${projectName}.mastra-create-`));
  return {
    rootPath,
    projectPath: path.join(rootPath, projectName),
  };
}

export async function cleanupOwnedStagingDirectory(rootPath: string): Promise<void> {
  await fs.rm(rootPath, { recursive: true, force: true });
}

export function existingTargetError(projectName: string): Error {
  return new Error(`A file or directory named "${projectName}" already exists. Please choose a different name.`);
}

export async function publishStagedProject({
  projectPath,
  targetPath,
  projectName,
}: {
  projectPath: string;
  targetPath: string;
  projectName: string;
}): Promise<void> {
  if (fsSync.existsSync(targetPath)) {
    throw existingTargetError(projectName);
  }

  try {
    await fs.rename(projectPath, targetPath);
  } catch (error) {
    if (fsSync.existsSync(targetPath)) {
      throw existingTargetError(projectName);
    }
    throw error;
  }
}

export async function writeEmptyScaffold({
  projectPath,
  projectName,
  versionTag,
  packageManager,
}: {
  projectPath: string;
  projectName: string;
  versionTag: string;
  packageManager: PackageManager;
}): Promise<void> {
  await fs.mkdir(path.join(projectPath, 'src/mastra'), { recursive: true });

  const mastraPackages = ['@mastra/core', 'mastra'];
  const resolved = await resolveMastraPackageVersions(mastraPackages, versionTag);
  if (resolved === undefined) {
    console.warn(
      `We could not resolve exact Mastra package versions for the "${versionTag}" channel, using the channel tag instead`,
    );
  }
  const coreVersion = resolved?.['@mastra/core'] ?? versionTag;
  const mastraVersion = resolved?.mastra ?? versionTag;

  const packageJson = {
    name: projectName,
    version: '1.0.0',
    private: true,
    type: 'module',
    engines: {
      node: '>=22.13.0',
    },
    scripts: {
      dev: 'mastra dev',
      build: 'mastra build',
      start: 'mastra start',
    },
    dependencies: {
      '@mastra/core': coreVersion,
    },
    devDependencies: {
      mastra: mastraVersion,
      typescript: '^6.0.3',
      '@types/node': 'latest',
    },
  };

  const writes = [
    fs.writeFile(path.join(projectPath, 'package.json'), `${JSON.stringify(packageJson, null, 2)}\n`, 'utf8'),
    fs.writeFile(path.join(projectPath, 'tsconfig.json'), `${JSON.stringify(EMPTY_TSCONFIG, null, 2)}\n`, 'utf8'),
    fs.writeFile(path.join(projectPath, '.gitignore'), EMPTY_GITIGNORE, 'utf8'),
    fs.writeFile(
      path.join(projectPath, 'src/mastra/index.ts'),
      "import { Mastra } from '@mastra/core/mastra';\n\nexport const mastra = new Mastra({});\n",
      'utf8',
    ),
  ];

  if (packageManager === 'pnpm') {
    writes.push(fs.writeFile(path.join(projectPath, 'pnpm-workspace.yaml'), PNPM_WORKSPACE, 'utf8'));
  }

  await Promise.all(writes);
}
