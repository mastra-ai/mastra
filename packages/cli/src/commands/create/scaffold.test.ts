import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AGENTS_MD,
  cleanupOwnedStagingDirectory,
  createOwnedStagingDirectory,
  EMPTY_GITIGNORE,
  EMPTY_TSCONFIG,
  PNPM_WORKSPACE,
  publishStagedProject,
  writeAgentsMd,
  writeEmptyScaffold,
  writePreviewRegistryConfig,
} from './utils';

vi.mock('execa');

const mockedExeca = vi.mocked(execa);

const temporaryDirectories: string[] = [];

async function createInvocationDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mastra-empty-scaffold-'));
  temporaryDirectories.push(directory);
  return directory;
}

async function listRelativeFiles(root: string, current = root): Promise<string[]> {
  const entries = await fs.readdir(current, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const absolutePath = path.join(current, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listRelativeFiles(root, absolutePath)));
    } else {
      files.push(path.relative(root, absolutePath));
    }
  }
  return files.sort();
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true })),
  );
});

beforeEach(() => {
  mockedExeca.mockReset();
  // Default: resolution fails so structural tests fall back to channel tags.
  mockedExeca.mockRejectedValue(new Error('npm unavailable') as never);
});

describe('empty scaffold', () => {
  it('writes the exact provider-free authored scaffold with channel tags', async () => {
    const invocationCwd = await createInvocationDirectory();
    const staging = await createOwnedStagingDirectory(invocationCwd, 'empty-project');

    await writeEmptyScaffold({
      projectPath: staging.projectPath,
      projectName: 'empty-project',
      versionTag: 'snapshot-channel',
      packageManager: 'npm',
    });

    expect(await listRelativeFiles(staging.projectPath)).toEqual([
      '.gitignore',
      'package.json',
      'src/mastra/index.ts',
      'tsconfig.json',
    ]);

    const manifest = JSON.parse(await fs.readFile(path.join(staging.projectPath, 'package.json'), 'utf8'));
    expect(manifest).toEqual({
      name: 'empty-project',
      version: '1.0.0',
      private: true,
      type: 'module',
      engines: { node: '>=22.13.0' },
      scripts: {
        dev: 'mastra dev',
        build: 'mastra build',
        start: 'mastra start',
      },
      dependencies: {
        '@mastra/core': 'snapshot-channel',
      },
      devDependencies: {
        mastra: 'snapshot-channel',
        typescript: '^6.0.3',
        '@types/node': 'latest',
      },
    });
    expect(await fs.readFile(path.join(staging.projectPath, 'tsconfig.json'), 'utf8')).toBe(
      `${JSON.stringify(EMPTY_TSCONFIG, null, 2)}\n`,
    );
    expect(await fs.readFile(path.join(staging.projectPath, '.gitignore'), 'utf8')).toBe(EMPTY_GITIGNORE);
    expect(await fs.readFile(path.join(staging.projectPath, 'src/mastra/index.ts'), 'utf8')).toBe(
      "import { Mastra } from '@mastra/core/mastra';\n\nexport const mastra = new Mastra({});\n",
    );
    // TypeScript 6 no longer loads @types/* automatically, so `process` needs the explicit node types.
    expect(JSON.parse(await fs.readFile(path.join(staging.projectPath, 'tsconfig.json'), 'utf8'))).toMatchObject({
      compilerOptions: { types: ['node'] },
    });

    const allContent = await Promise.all(
      (await listRelativeFiles(staging.projectPath)).map(file =>
        fs.readFile(path.join(staging.projectPath, file), 'utf8'),
      ),
    );
    expect(allContent.join('\n')).not.toMatch(/openai|anthropic|google|xai|weather|agent|workflow|memory|storage/i);
  });

  it('ignores local env files but keeps .env.example committable', async () => {
    const invocationCwd = await createInvocationDirectory();
    const staging = await createOwnedStagingDirectory(invocationCwd, 'env-project');
    await writeEmptyScaffold({
      projectPath: staging.projectPath,
      projectName: 'env-project',
      versionTag: 'latest',
      packageManager: 'npm',
    });
    execFileSync('git', ['init', '-q'], { cwd: staging.projectPath });

    const isIgnored = (file: string) =>
      spawnSync('git', ['check-ignore', '-q', file], { cwd: staging.projectPath }).status === 0;

    expect(isIgnored('.env')).toBe(true);
    expect(isIgnored('.env.local')).toBe(true);
    expect(isIgnored('.env.production')).toBe(true);
    expect(isIgnored('.env.example')).toBe(false);
  });

  it('adds only the approved pnpm workspace file when pnpm is selected', async () => {
    const invocationCwd = await createInvocationDirectory();
    const staging = await createOwnedStagingDirectory(invocationCwd, 'pnpm-project');

    await writeEmptyScaffold({
      projectPath: staging.projectPath,
      projectName: 'pnpm-project',
      versionTag: 'beta',
      packageManager: 'pnpm',
    });

    expect(await listRelativeFiles(staging.projectPath)).toEqual([
      '.gitignore',
      'package.json',
      'pnpm-workspace.yaml',
      'src/mastra/index.ts',
      'tsconfig.json',
    ]);
    expect(await fs.readFile(path.join(staging.projectPath, 'pnpm-workspace.yaml'), 'utf8')).toBe(PNPM_WORKSPACE);
  });

  it('does not add package-manager metadata or a pnpm workspace when bun is selected', async () => {
    const invocationCwd = await createInvocationDirectory();
    const staging = await createOwnedStagingDirectory(invocationCwd, 'bun-project');

    await writeEmptyScaffold({
      projectPath: staging.projectPath,
      projectName: 'bun-project',
      versionTag: 'latest',
      packageManager: 'bun',
    });

    expect(await listRelativeFiles(staging.projectPath)).toEqual([
      '.gitignore',
      'package.json',
      'src/mastra/index.ts',
      'tsconfig.json',
    ]);
    const manifest = JSON.parse(await fs.readFile(path.join(staging.projectPath, 'package.json'), 'utf8'));
    expect(manifest.packageManager).toBeUndefined();
    expect(manifest.devEngines).toBeUndefined();
  });

  it('allows only package-manager install artifacts beyond the authored scaffold', async () => {
    const invocationCwd = await createInvocationDirectory();
    const staging = await createOwnedStagingDirectory(invocationCwd, 'installed-project');
    await writeEmptyScaffold({
      projectPath: staging.projectPath,
      projectName: 'installed-project',
      versionTag: 'latest',
      packageManager: 'npm',
    });

    await fs.mkdir(path.join(staging.projectPath, 'node_modules/@mastra/core'), { recursive: true });
    await fs.mkdir(path.join(staging.projectPath, 'node_modules/mastra'), { recursive: true });
    await fs.writeFile(path.join(staging.projectPath, 'package-lock.json'), '{}\n');
    await fs.writeFile(
      path.join(staging.projectPath, 'node_modules/@mastra/core/package.json'),
      JSON.stringify({ version: '1.50.2' }),
    );
    await fs.writeFile(
      path.join(staging.projectPath, 'node_modules/mastra/package.json'),
      JSON.stringify({ version: '1.22.0' }),
    );

    const topLevel = (await fs.readdir(staging.projectPath)).sort();
    expect(topLevel).toEqual([
      '.gitignore',
      'node_modules',
      'package-lock.json',
      'package.json',
      'src',
      'tsconfig.json',
    ]);
    const manifest = JSON.parse(await fs.readFile(path.join(staging.projectPath, 'package.json'), 'utf8'));
    expect(manifest.dependencies['@mastra/core']).toBe('latest');
    expect(manifest.devDependencies.mastra).toBe('latest');
    expect(
      JSON.parse(await fs.readFile(path.join(staging.projectPath, 'node_modules/@mastra/core/package.json'), 'utf8'))
        .version,
    ).not.toBe(
      JSON.parse(await fs.readFile(path.join(staging.projectPath, 'node_modules/mastra/package.json'), 'utf8')).version,
    );
  });

  it('writes exact resolved Mastra package versions on successful resolution', async () => {
    mockedExeca.mockImplementation(((_cmd: string, args: string[]) => {
      const pkg = args?.[1];
      if (pkg === '@mastra/core') return Promise.resolve({ stdout: '1.55.0-alpha.0\n' }) as never;
      if (pkg === 'mastra') return Promise.resolve({ stdout: '1.21.0-alpha.0\n' }) as never;
      return Promise.reject(new Error('unexpected')) as never;
    }) as never);

    const invocationCwd = await createInvocationDirectory();
    const staging = await createOwnedStagingDirectory(invocationCwd, 'exact-project');

    await writeEmptyScaffold({
      projectPath: staging.projectPath,
      projectName: 'exact-project',
      versionTag: 'alpha',
      packageManager: 'npm',
    });

    const manifest = JSON.parse(await fs.readFile(path.join(staging.projectPath, 'package.json'), 'utf8'));
    expect(manifest.dependencies['@mastra/core']).toBe('1.55.0-alpha.0');
    expect(manifest.devDependencies.mastra).toBe('1.21.0-alpha.0');
  });

  it('warns once and falls back to the channel tag when resolution fails', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const invocationCwd = await createInvocationDirectory();
    const staging = await createOwnedStagingDirectory(invocationCwd, 'fallback-project');

    await writeEmptyScaffold({
      projectPath: staging.projectPath,
      projectName: 'fallback-project',
      versionTag: 'alpha',
      packageManager: 'npm',
    });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();

    const manifest = JSON.parse(await fs.readFile(path.join(staging.projectPath, 'package.json'), 'utf8'));
    expect(manifest.dependencies['@mastra/core']).toBe('alpha');
    expect(manifest.devDependencies.mastra).toBe('alpha');
  });

  it('never produces a partial mixture of exact versions and channel tags', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let callCount = 0;
    mockedExeca.mockImplementation((() => {
      callCount++;
      if (callCount === 1) return Promise.resolve({ stdout: '1.55.0-alpha.0\n' }) as never;
      return Promise.reject(new Error('npm error')) as never;
    }) as never);

    const invocationCwd = await createInvocationDirectory();
    const staging = await createOwnedStagingDirectory(invocationCwd, 'partial-project');

    await writeEmptyScaffold({
      projectPath: staging.projectPath,
      projectName: 'partial-project',
      versionTag: 'alpha',
      packageManager: 'npm',
    });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();

    const manifest = JSON.parse(await fs.readFile(path.join(staging.projectPath, 'package.json'), 'utf8'));
    expect(manifest.dependencies['@mastra/core']).toBe('alpha');
    expect(manifest.devDependencies.mastra).toBe('alpha');
  });
});

describe('owned staging publication', () => {
  it('creates a sibling owned staging root and atomically publishes its project directory', async () => {
    const invocationCwd = await createInvocationDirectory();
    const staging = await createOwnedStagingDirectory(invocationCwd, 'published-project');
    expect(path.dirname(staging.rootPath)).toBe(invocationCwd);
    expect(path.basename(staging.rootPath)).toMatch(/^\.published-project\.mastra-create-/);

    await writeEmptyScaffold({
      projectPath: staging.projectPath,
      projectName: 'published-project',
      versionTag: 'latest',
      packageManager: 'npm',
    });
    const targetPath = path.join(invocationCwd, 'published-project');
    await publishStagedProject({ projectPath: staging.projectPath, targetPath, projectName: 'published-project' });
    await cleanupOwnedStagingDirectory(staging.rootPath);

    expect(await fs.readFile(path.join(targetPath, 'package.json'), 'utf8')).toContain('published-project');
    await expect(fs.stat(staging.rootPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves a target that appears before publication and cleans only owned staging', async () => {
    const invocationCwd = await createInvocationDirectory();
    const staging = await createOwnedStagingDirectory(invocationCwd, 'raced-project');
    await writeEmptyScaffold({
      projectPath: staging.projectPath,
      projectName: 'raced-project',
      versionTag: 'latest',
      packageManager: 'npm',
    });
    const targetPath = path.join(invocationCwd, 'raced-project');
    await fs.mkdir(targetPath);
    await fs.writeFile(path.join(targetPath, 'sentinel.txt'), 'preserve me');

    await expect(
      publishStagedProject({ projectPath: staging.projectPath, targetPath, projectName: 'raced-project' }),
    ).rejects.toThrow('already exists');
    await cleanupOwnedStagingDirectory(staging.rootPath);

    expect(await fs.readFile(path.join(targetPath, 'sentinel.txt'), 'utf8')).toBe('preserve me');
    await expect(fs.stat(staging.rootPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('AGENTS.md', () => {
  it('writes AGENTS.md pointing coding agents at the Mastra skill and the bundled package docs', async () => {
    const projectPath = await createInvocationDirectory();

    await expect(writeAgentsMd(projectPath)).resolves.toBe(true);

    const content = await fs.readFile(path.join(projectPath, 'AGENTS.md'), 'utf8');
    expect(content).toBe(AGENTS_MD);
    expect(content).toContain('.agents/skills/mastra/SKILL.md');
    expect(content).toContain('node_modules/@mastra/core/dist/docs/');
    expect(content).toContain('node_modules/@mastra/<package>/dist/docs/');
  });

  it('keeps an AGENTS.md the template already has', async () => {
    const projectPath = await createInvocationDirectory();
    await fs.writeFile(path.join(projectPath, 'AGENTS.md'), '# Template instructions\n', 'utf8');

    await expect(writeAgentsMd(projectPath)).resolves.toBe(false);

    expect(await fs.readFile(path.join(projectPath, 'AGENTS.md'), 'utf8')).toBe('# Template instructions\n');
  });

  it.skipIf(process.platform === 'win32')('never writes through an AGENTS.md symlink', async () => {
    const projectPath = await createInvocationDirectory();
    const outsidePath = path.join(await createInvocationDirectory(), 'outside.md');
    await fs.symlink(outsidePath, path.join(projectPath, 'AGENTS.md'));

    await expect(writeAgentsMd(projectPath)).resolves.toBe(false);

    await expect(fs.stat(outsidePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('preview registry config', () => {
  const previewRegistry = 'https://us-central1-npm.pkg.dev/mastra-cloud/mastra-npm-virtual/';

  it('keeps the Mastra preview registry in the project .npmrc so later installs find snapshot versions', async () => {
    const projectPath = await createInvocationDirectory();

    await expect(writePreviewRegistryConfig(projectPath, previewRegistry)).resolves.toBe(true);

    expect(await fs.readFile(path.join(projectPath, '.npmrc'), 'utf8')).toBe(`registry=${previewRegistry}\n`);
  });

  it('appends to a template .npmrc without dropping its settings', async () => {
    const projectPath = await createInvocationDirectory();
    await fs.writeFile(path.join(projectPath, '.npmrc'), 'engine-strict=true', 'utf8');

    await writePreviewRegistryConfig(projectPath, previewRegistry);

    expect(await fs.readFile(path.join(projectPath, '.npmrc'), 'utf8')).toBe(
      `engine-strict=true\nregistry=${previewRegistry}\n`,
    );
  });

  it('leaves an existing .npmrc untouched when it cannot be read', async () => {
    const projectPath = await createInvocationDirectory();
    const npmrcPath = path.join(projectPath, '.npmrc');
    await fs.writeFile(npmrcPath, 'engine-strict=true\n', 'utf8');
    const readError = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    const readFile = vi.spyOn(fs, 'readFile').mockRejectedValueOnce(readError);

    try {
      await expect(writePreviewRegistryConfig(projectPath, previewRegistry)).rejects.toBe(readError);
    } finally {
      readFile.mockRestore();
    }

    expect(await fs.readFile(npmrcPath, 'utf8')).toBe('engine-strict=true\n');
  });

  it('refuses a symlinked .npmrc and leaves the file it points to untouched', async () => {
    const projectPath = await createInvocationDirectory();
    const outside = path.join(await createInvocationDirectory(), 'user.npmrc');
    await fs.writeFile(outside, '//registry.npmjs.org/:_authToken=secret\n', 'utf8');
    await fs.symlink(outside, path.join(projectPath, '.npmrc'));

    await expect(writePreviewRegistryConfig(projectPath, previewRegistry)).rejects.toThrow(/not a regular file/);

    expect(await fs.readFile(outside, 'utf8')).toBe('//registry.npmjs.org/:_authToken=secret\n');
    expect((await fs.lstat(path.join(projectPath, '.npmrc'))).isSymbolicLink()).toBe(true);
  });

  it('refuses a symlink swapped in after the check instead of writing through it', async () => {
    const projectPath = await createInvocationDirectory();
    const npmrcPath = path.join(projectPath, '.npmrc');
    const outside = path.join(await createInvocationDirectory(), 'user.npmrc');
    await fs.writeFile(outside, 'kept=true\n', 'utf8');
    const realLstat = fs.lstat;
    const lstat = vi.spyOn(fs, 'lstat').mockImplementationOnce(async target => {
      const result = await realLstat(target).catch(() => undefined);
      await fs.symlink(outside, npmrcPath);
      if (!result) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return result;
    });

    try {
      await expect(writePreviewRegistryConfig(projectPath, previewRegistry)).rejects.toMatchObject({ code: 'ELOOP' });
    } finally {
      lstat.mockRestore();
    }

    expect(await fs.readFile(outside, 'utf8')).toBe('kept=true\n');
  });

  it('refuses a symlink swapped in after the read instead of writing through it', async () => {
    const projectPath = await createInvocationDirectory();
    const npmrcPath = path.join(projectPath, '.npmrc');
    await fs.writeFile(npmrcPath, 'engine-strict=true\n', 'utf8');
    const outside = path.join(await createInvocationDirectory(), 'user.npmrc');
    await fs.writeFile(outside, 'kept=true\n', 'utf8');
    const realReadFile = fs.readFile;
    const readFile = vi.spyOn(fs, 'readFile').mockImplementationOnce(async (...args) => {
      const content = await realReadFile(...args);
      await fs.rm(npmrcPath);
      await fs.symlink(outside, npmrcPath);
      return content;
    });

    try {
      await expect(writePreviewRegistryConfig(projectPath, previewRegistry)).rejects.toMatchObject({ code: 'ELOOP' });
      expect(readFile).toHaveBeenCalledTimes(1);
    } finally {
      readFile.mockRestore();
    }

    expect(await fs.readFile(outside, 'utf8')).toBe('kept=true\n');
  });

  describe('when no registry is passed', () => {
    const names = [
      'pnpm_config_registry',
      'PNPM_CONFIG_REGISTRY',
      'npm_config_registry',
      'NPM_CONFIG_REGISTRY',
    ] as const;
    const saved = new Map<string, string | undefined>();

    beforeEach(() => {
      for (const name of names) {
        saved.set(name, process.env[name]);
        delete process.env[name];
      }
    });

    afterEach(() => {
      for (const name of names) {
        const value = saved.get(name);
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });

    it('writes nothing when no registry environment variable is set', async () => {
      const projectPath = await createInvocationDirectory();

      await expect(writePreviewRegistryConfig(projectPath)).resolves.toBe(false);

      expect(await listRelativeFiles(projectPath)).toEqual([]);
    });

    it.each(names)('persists the preview registry from %s', async envName => {
      const projectPath = await createInvocationDirectory();
      process.env[envName] = previewRegistry;

      await expect(writePreviewRegistryConfig(projectPath)).resolves.toBe(true);

      expect(await fs.readFile(path.join(projectPath, '.npmrc'), 'utf8')).toBe(`registry=${previewRegistry}\n`);
    });

    it('prefers pnpm_config_registry over npm_config_registry', async () => {
      const projectPath = await createInvocationDirectory();
      process.env.npm_config_registry = 'https://registry.npmjs.org/';
      process.env.pnpm_config_registry = previewRegistry;

      await expect(writePreviewRegistryConfig(projectPath)).resolves.toBe(true);

      expect(await fs.readFile(path.join(projectPath, '.npmrc'), 'utf8')).toBe(`registry=${previewRegistry}\n`);
    });
  });

  it.each([
    ['the public npm registry is set', 'https://registry.npmjs.org/'],
    ['a private mirror is set', 'https://npm.internal.example.com/'],
    ['another Artifact Registry project is set', 'https://us-central1-npm.pkg.dev/someone-else/npm/'],
  ])('writes nothing when %s', async (_name, registry) => {
    const projectPath = await createInvocationDirectory();

    await expect(writePreviewRegistryConfig(projectPath, registry)).resolves.toBe(false);

    expect(await listRelativeFiles(projectPath)).toEqual([]);
  });
});
