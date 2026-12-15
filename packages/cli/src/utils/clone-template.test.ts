// oxlint-disable-next-line mastra/import-order
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock getPackageManager before any other imports that might use it
vi.mock('../commands/utils', () => ({
  getPackageManager: vi.fn(() => 'npm'),
}));

import * as p from '@clack/prompts';
import { execa } from 'execa';
import yoctoSpinner from 'yocto-spinner';

// Explicit virtual volume: relative paths resolve against the live `process.cwd()`
// rather than memfs's implicit `/` default. Created with `vi.hoisted` so the test
// and the mocked `node:fs/promises` share one volume across `vi.resetModules()`.
const memfsState = await vi.hoisted(async () => {
  const { memfs } = await import('memfs');
  return memfs({}, { process: { ...process, cwd: () => process.cwd() } });
});
const { vol } = memfsState;

vi.mock('@clack/prompts', () => ({
  log: {
    warn: vi.fn(),
  },
}));

// Mock yocto-spinner
vi.mock('yocto-spinner', () => ({
  default: vi.fn(() => ({
    start: vi.fn().mockReturnThis(),
    success: vi.fn(),
    error: vi.fn(),
  })),
}));

vi.mock('execa', () => ({
  execa: vi.fn(),
}));

const degitState = vi.hoisted(() => ({ degit: vi.fn(), clone: vi.fn() }));
vi.mock('degit', () => ({ default: degitState.degit }));

vi.mock('path', () => {
  const pathResolve = vi.fn((...args) => {
    const joined = args.filter(Boolean).join('/');
    return joined.startsWith('/') ? joined : '/' + joined;
  });
  const pathJoin = vi.fn((...args) => args.filter(Boolean).join('/'));
  const pathDirname = vi.fn((value: string) => value.slice(0, value.lastIndexOf('/')) || '/');

  return {
    default: {
      resolve: pathResolve,
      join: pathJoin,
      dirname: pathDirname,
      sep: '/',
    },
    resolve: pathResolve,
    join: pathJoin,
    dirname: pathDirname,
    sep: '/',
  };
});

beforeEach(() => {
  vol.reset();
  vi.resetAllMocks();
  vi.clearAllMocks();
  degitState.degit.mockReturnValue({ clone: degitState.clone });
  // Reset modules to ensure mocks are applied
  vi.resetModules();
});

// Mock fs to the same explicitly-configured volume as the test assertions.
vi.mock('node:fs/promises', async () => {
  return {
    default: memfsState.fs.promises,
    ...memfsState.fs.promises,
  };
});

describe('clone-template', () => {
  describe('cloneTemplate', () => {
    const mockTemplate = {
      githubUrl: 'https://github.com/mastra-ai/template-test',
      title: 'Test Template',
      slug: 'template-test',
      agents: [],
      mcp: [],
      tools: [],
      networks: [],
      workflows: [],
    };

    const cloneWithFile = (files: Record<string, string>) =>
      degitState.clone.mockImplementation(async () => {
        vol.fromJSON(files);
      });

    it('should clone template successfully using degit', async () => {
      cloneWithFile({ '/test-project/README.md': 'template' });

      const { cloneTemplate } = await import('./clone-template');
      const result = await cloneTemplate({
        template: mockTemplate,
        projectName: 'test-project',
      });

      expect(result).toBe('/test-project');
      expect(degitState.degit).toHaveBeenCalledWith('mastra-ai/template-test');
      expect(degitState.clone).toHaveBeenCalledWith('/test-project');
      expect(execa).not.toHaveBeenCalled();
    });

    it('suppresses spinner output when cloning silently', async () => {
      cloneWithFile({ '/test-project/README.md': 'template' });

      const { cloneTemplate } = await import('./clone-template');
      await cloneTemplate({ template: mockTemplate, projectName: 'test-project', silent: true });

      expect(yoctoSpinner).not.toHaveBeenCalled();
    });

    it('should fallback to git clone when degit fails', async () => {
      degitState.clone.mockRejectedValueOnce(new Error('degit failed'));
      const mockExec = vi.fn().mockResolvedValueOnce({ stdout: '', stderr: '' }); // git clone succeeds
      vi.mocked(execa).mockImplementation(mockExec as never);

      const { cloneTemplate } = await import('./clone-template');
      const result = await cloneTemplate({
        template: mockTemplate,
        projectName: 'test-project',
      });

      expect(result).toBe('/test-project');
      expect(degitState.degit).toHaveBeenCalledWith('mastra-ai/template-test');
      expect(mockExec).toHaveBeenCalledWith(
        'git',
        ['clone', 'https://github.com/mastra-ai/template-test', '/test-project'],
        { cwd: process.cwd() },
      );
    });

    it('waits for an aborted degit clone to settle and keeps its late output removed', async () => {
      const controller = new AbortController();
      let finishClone: (() => void) | undefined;
      degitState.clone.mockImplementation(
        () =>
          new Promise<void>(resolve => {
            finishClone = () => {
              vol.fromJSON({ '/test-project/late.txt': 'cloned after abort' });
              resolve();
            };
            queueMicrotask(() => controller.abort());
          }),
      );
      const mockExec = vi.fn();
      vi.mocked(execa).mockImplementation(mockExec as never);

      const { cloneTemplate } = await import('./clone-template');
      const clonePromise = cloneTemplate({
        template: mockTemplate,
        projectName: 'test-project',
        signal: controller.signal,
      });
      const rejection = expect(clonePromise).rejects.toMatchObject({ name: 'AbortError' });

      await vi.waitFor(() => expect(controller.signal.aborted).toBe(true));
      expect(finishClone).toBeTypeOf('function');
      finishClone!();

      await rejection;
      expect(degitState.degit).toHaveBeenCalledTimes(1);
      expect(mockExec).not.toHaveBeenCalled();
      expect(vol.existsSync('/test-project')).toBe(false);
    });

    it('cancels a stalled degit download when the clone is aborted', async () => {
      const controller = new AbortController();
      degitState.degit.mockImplementationOnce((_source, options) => ({
        clone: async (targetPath: string) => {
          const fetch = (options as { fetch: (url: string, destination: string) => Promise<void> }).fetch;
          const download = fetch('https://192.0.2.1/archive.tar.gz', targetPath);
          controller.abort();
          await download;
        },
      }));

      const { cloneTemplate } = await import('./clone-template');
      const clonePromise = cloneTemplate({
        template: mockTemplate,
        projectName: 'test-project',
        signal: controller.signal,
      });

      await expect(clonePromise).rejects.toMatchObject({ name: 'AbortError' });
      expect(degitState.degit).toHaveBeenCalledWith('mastra-ai/template-test', {
        fetch: expect.any(Function),
        git: expect.any(Object),
      });
      expect(vol.existsSync('/test-project')).toBe(false);
    });

    it('cancels degit git ref lookups with the clone signal', async () => {
      const controller = new AbortController();
      const repository = {
        url: 'https://github.com/mastra-ai/template-test',
        ssh: 'ssh://git@github.com/mastra-ai/template-test',
        transport: 'https',
        ref: 'HEAD',
      };
      let markStarted: (() => void) | undefined;
      const started = new Promise<void>(resolve => {
        markStarted = resolve;
      });
      degitState.degit.mockImplementationOnce((_source, options) => ({
        clone: async () => {
          const git = (options as { git: { fetchRefs: (repo: typeof repository) => Promise<unknown> } }).git;
          await git.fetchRefs(repository);
        },
      }));
      vi.mocked(execa).mockImplementation(((command, args, options) => {
        markStarted?.();
        return new Promise((_resolve, reject) => {
          (options as { cancelSignal?: AbortSignal }).cancelSignal?.addEventListener(
            'abort',
            () => {
              const error = new Error('aborted');
              error.name = 'AbortError';
              reject(error);
            },
            { once: true },
          );
        });
      }) as never);

      const { cloneTemplate } = await import('./clone-template');
      const clonePromise = cloneTemplate({
        template: mockTemplate,
        projectName: 'test-project',
        signal: controller.signal,
      });

      await started;
      controller.abort();

      await expect(clonePromise).rejects.toMatchObject({ name: 'AbortError' });
      expect(execa).toHaveBeenCalledWith('git', ['ls-remote', repository.url], {
        cancelSignal: controller.signal,
        forceKillAfterDelay: 500,
        detached: process.platform !== 'win32',
      });
      expect(vol.existsSync('/test-project')).toBe(false);
    });

    it('cancels degit git fallback clones with the clone signal', async () => {
      const controller = new AbortController();
      const repository = {
        url: 'https://github.com/mastra-ai/template-test',
        ssh: 'ssh://git@github.com/mastra-ai/template-test',
        transport: 'https',
        ref: 'main',
      };
      let markStarted: (() => void) | undefined;
      const started = new Promise<void>(resolve => {
        markStarted = resolve;
      });
      degitState.degit.mockImplementationOnce((_source, options) => ({
        clone: async () => {
          const git = (options as { git: { clone: (repo: typeof repository, dest: string) => Promise<void> } }).git;
          await git.clone(repository, '/test-project');
        },
      }));
      vi.mocked(execa).mockImplementation(((command, args, options) => {
        markStarted?.();
        return new Promise((_resolve, reject) => {
          (options as { cancelSignal?: AbortSignal }).cancelSignal?.addEventListener(
            'abort',
            () => {
              const error = new Error('aborted');
              error.name = 'AbortError';
              reject(error);
            },
            { once: true },
          );
        });
      }) as never);

      const { cloneTemplate } = await import('./clone-template');
      const clonePromise = cloneTemplate({
        template: mockTemplate,
        projectName: 'test-project',
        signal: controller.signal,
      });

      await started;
      controller.abort();

      await expect(clonePromise).rejects.toMatchObject({ name: 'AbortError' });
      expect(execa).toHaveBeenCalledWith('git', ['clone', '--depth', '1', repository.url, '/test-project'], {
        cwd: process.cwd(),
        cancelSignal: controller.signal,
        forceKillAfterDelay: 500,
        detached: process.platform !== 'win32',
      });
      expect(vol.existsSync('/test-project')).toBe(false);
    });

    it('cleans partial degit output before falling back to git clone', async () => {
      degitState.clone.mockImplementation(async () => {
        vol.fromJSON({ '/test-project/partial.txt': 'incomplete' });
        throw new Error('degit failed');
      });
      const mockExec = vi.fn().mockImplementation(async () => {
        expect(vol.existsSync('/test-project/partial.txt')).toBe(false);
        vol.fromJSON({ '/test-project/package.json': JSON.stringify({ name: 'template' }) });
        return { stdout: '', stderr: '' };
      });
      vi.mocked(execa).mockImplementation(mockExec as never);

      const { cloneTemplate } = await import('./clone-template');
      await cloneTemplate({ template: mockTemplate, projectName: 'test-project' });

      expect(vol.existsSync('/test-project/partial.txt')).toBe(false);
      expect(JSON.parse(vol.readFileSync('/test-project/package.json', 'utf8') as string).name).toBe('test-project');
    });

    it('should fallback to git clone when degit exits successfully without files', async () => {
      const mockExec = vi.fn().mockResolvedValueOnce({ stdout: '', stderr: '' });
      vi.mocked(execa).mockImplementation(mockExec as never);

      const { cloneTemplate } = await import('./clone-template');
      const result = await cloneTemplate({
        template: mockTemplate,
        projectName: 'test-project',
      });

      expect(result).toBe('/test-project');
      expect(mockExec).toHaveBeenCalledWith(
        'git',
        ['clone', 'https://github.com/mastra-ai/template-test', '/test-project'],
        { cwd: process.cwd() },
      );
    });

    it('should update package.json with new project name', async () => {
      cloneWithFile({ '/test-project/package.json': JSON.stringify({ name: 'old-name', version: '1.0.0' }) });

      const { cloneTemplate } = await import('./clone-template');
      await cloneTemplate({
        template: mockTemplate,
        projectName: 'test-project',
      });

      const fs = await import('node:fs/promises');
      const packageJson = JSON.parse(await fs.readFile('/test-project/package.json', 'utf-8'));
      expect(packageJson.name).toBe('test-project');
      expect(packageJson.version).toBe('1.0.0');
    });

    it('warns and succeeds when package.json is missing', async () => {
      cloneWithFile({ '/test-project/README.md': 'template' });

      const { cloneTemplate } = await import('./clone-template');

      await expect(
        cloneTemplate({
          template: mockTemplate,
          projectName: 'test-project',
        }),
      ).resolves.toBe('/test-project');
      expect(p.log.warn).toHaveBeenCalledWith(expect.stringContaining('Could not update package.json:'));
      expect(p.log.warn).toHaveBeenCalledWith(expect.stringContaining('ENOENT'));
    });

    it('warns and succeeds when package.json contains invalid JSON', async () => {
      cloneWithFile({ '/test-project/package.json': '{invalid json' });

      const { cloneTemplate } = await import('./clone-template');

      await expect(
        cloneTemplate({
          template: mockTemplate,
          projectName: 'test-project',
        }),
      ).resolves.toBe('/test-project');
      expect(p.log.warn).toHaveBeenCalledWith(expect.stringContaining('Could not update package.json:'));
      expect(p.log.warn).toHaveBeenCalledWith(expect.stringMatching(/JSON|Unexpected/));
    });

    it('warns and succeeds when package.json cannot be written', async () => {
      cloneWithFile({ '/test-project/package.json': JSON.stringify({ name: 'template' }) });
      const fs = await import('node:fs/promises');
      vi.spyOn(fs.default, 'writeFile').mockRejectedValueOnce(new Error('disk full'));

      const { cloneTemplate } = await import('./clone-template');

      await expect(
        cloneTemplate({
          template: mockTemplate,
          projectName: 'test-project',
        }),
      ).resolves.toBe('/test-project');
      expect(p.log.warn).toHaveBeenCalledWith('Could not update package.json: disk full');
    });

    it('includes non-Error rejection details in the warning', async () => {
      cloneWithFile({ '/test-project/package.json': JSON.stringify({ name: 'template' }) });
      const fs = await import('node:fs/promises');
      vi.spyOn(fs.default, 'writeFile').mockRejectedValueOnce('disk full');

      const { cloneTemplate } = await import('./clone-template');

      await expect(
        cloneTemplate({
          template: mockTemplate,
          projectName: 'test-project',
        }),
      ).resolves.toBe('/test-project');
      expect(p.log.warn).toHaveBeenCalledWith('Could not update package.json: disk full');
    });

    it('should throw error if directory already exists', async () => {
      vol.fromJSON({ '/existing-project/some-file.txt': 'content' });

      const { cloneTemplate } = await import('./clone-template');

      await expect(
        cloneTemplate({
          template: mockTemplate,
          projectName: 'existing-project',
        }),
      ).rejects.toThrow('Directory existing-project already exists');
    });

    it('removes partial output if both degit and git clone fail', async () => {
      degitState.clone.mockImplementationOnce(async () => {
        vol.fromJSON({ '/test-project/degit-partial.txt': 'incomplete' });
        throw new Error('degit failed');
      });
      const mockExec = vi.fn().mockImplementationOnce(async () => {
        vol.fromJSON({ '/test-project/git-partial.txt': 'incomplete' });
        throw new Error('git clone failed');
      });
      vi.mocked(execa).mockImplementation(mockExec as never);

      const { cloneTemplate } = await import('./clone-template');

      await expect(
        cloneTemplate({
          template: mockTemplate,
          projectName: 'test-project',
        }),
      ).rejects.toThrow('Failed to clone repository');
      expect(vol.existsSync('/test-project')).toBe(false);

      cloneWithFile({ '/test-project/README.md': 'template' });
      await expect(cloneTemplate({ template: mockTemplate, projectName: 'test-project' })).resolves.toBe(
        '/test-project',
      );
    });

    it('should use custom target directory when provided', async () => {
      cloneWithFile({ '/custom/path/test-project/README.md': 'template' });

      const { cloneTemplate } = await import('./clone-template');
      const result = await cloneTemplate({
        template: mockTemplate,
        projectName: 'test-project',
        targetDir: '/custom/path',
      });

      expect(result).toBe('/custom/path/test-project');
      expect(degitState.degit).toHaveBeenCalledWith('mastra-ai/template-test');
      expect(degitState.clone).toHaveBeenCalledWith('/custom/path/test-project');
    });

    it('should clone from beta branch when branch is specified with degit', async () => {
      cloneWithFile({ '/test-project/README.md': 'template' });

      const { cloneTemplate } = await import('./clone-template');
      const result = await cloneTemplate({
        template: mockTemplate,
        projectName: 'test-project',
        branch: 'beta',
      });

      expect(result).toBe('/test-project');
      expect(degitState.degit).toHaveBeenCalledWith('mastra-ai/template-test#beta');
      expect(degitState.clone).toHaveBeenCalledWith('/test-project');
    });

    it('should clone from beta branch with git clone when degit fails', async () => {
      degitState.clone.mockRejectedValueOnce(new Error('degit failed'));
      const mockExec = vi.fn().mockResolvedValueOnce({ stdout: '', stderr: '' });
      vi.mocked(execa).mockImplementation(mockExec as never);

      const { cloneTemplate } = await import('./clone-template');
      const result = await cloneTemplate({
        template: mockTemplate,
        projectName: 'test-project',
        branch: 'beta',
      });

      expect(result).toBe('/test-project');
      expect(degitState.degit).toHaveBeenCalledWith('mastra-ai/template-test#beta');
      expect(mockExec).toHaveBeenCalledWith(
        'git',
        ['clone', '--branch', 'beta', 'https://github.com/mastra-ai/template-test', '/test-project'],
        { cwd: process.cwd() },
      );
    });

    it('preserves arbitrary template content without creating .env', async () => {
      const packageJson = {
        name: 'old-name',
        dependencies: {
          '@ai-sdk/anthropic': '^3.0.1',
          '@mastra/core': 'custom-channel',
        },
      };
      const agent = "import { anthropic } from '@ai-sdk/anthropic';\nconst model = 'anthropic/custom-model';\n";
      const readme = 'Use ANTHROPIC_API_KEY with this provider-owned template.';
      const envExample = 'MODEL=anthropic/custom-model\nANTHROPIC_API_KEY=\n';
      cloneWithFile({
        '/test-project/package.json': JSON.stringify(packageJson),
        '/test-project/src/mastra/agent.ts': agent,
        '/test-project/README.md': readme,
        '/test-project/.env.example': envExample,
      });

      const { cloneTemplate } = await import('./clone-template');
      await cloneTemplate({ template: mockTemplate, projectName: 'test-project' });

      const fs = await import('node:fs/promises');
      expect(await fs.readFile('/test-project/src/mastra/agent.ts', 'utf8')).toBe(agent);
      expect(await fs.readFile('/test-project/README.md', 'utf8')).toBe(readme);
      expect(await fs.readFile('/test-project/.env.example', 'utf8')).toBe(envExample);
      await expect(fs.stat('/test-project/.env')).rejects.toMatchObject({ code: 'ENOENT' });
      expect(JSON.parse(await fs.readFile('/test-project/package.json', 'utf8'))).toEqual({
        ...packageJson,
        name: 'test-project',
      });
    });

    describe('GitHub subfolder sources', () => {
      const subfolderTemplate = {
        ...mockTemplate,
        githubUrl: 'https://github.com/mastra-ai/mastra',
        title: 'mastra-ai/mastra/templates/template-agent-harness',
        slug: 'template-agent-harness',
        source: { owner: 'mastra-ai', repo: 'mastra', path: 'templates/template-agent-harness' },
      };

      async function stagingEntries() {
        const fs = await import('node:fs/promises');
        return fs.readdir('/staging');
      }

      it.each([
        [undefined, undefined, 'mastra-ai/mastra/templates/template-agent-harness'],
        ['main', undefined, 'mastra-ai/mastra/templates/template-agent-harness#main'],
        ['feature/foo', undefined, 'mastra-ai/mastra/templates/template-agent-harness#feature/foo'],
        ['v2', 'beta', 'mastra-ai/mastra/templates/template-agent-harness#v2'],
        [undefined, 'beta', 'mastra-ai/mastra/templates/template-agent-harness#beta'],
      ])('passes ref %s (internal branch %s) to degit as %s', async (ref, branch, degitSource) => {
        cloneWithFile({ '/test-project/package.json': '{}' });

        const { cloneTemplate } = await import('./clone-template');
        await cloneTemplate({
          template: { ...subfolderTemplate, source: { ...subfolderTemplate.source, ref } },
          projectName: 'test-project',
          branch,
        });

        expect(degitState.degit).toHaveBeenCalledTimes(1);
        expect(degitState.degit).toHaveBeenCalledWith(degitSource);
        expect(degitState.clone).toHaveBeenCalledWith('/test-project');
      });

      it('copies only the subfolder through the git fallback and removes the temporary clone', async () => {
        vol.mkdirSync('/staging', { recursive: true });
        degitState.clone.mockRejectedValueOnce(new Error('degit failed'));
        let cloneDir = '';
        const mockExec = vi.fn(async (_file: string, args: string[]) => {
          cloneDir = args.at(-1)!;
          vol.fromJSON({
            [`${cloneDir}/templates/template-agent-harness/package.json`]: JSON.stringify({
              name: 'template-agent-harness',
            }),
            [`${cloneDir}/templates/template-agent-harness/src/mastra/index.ts`]:
              'export const mastra = new Mastra({});',
            [`${cloneDir}/templates/other/package.json`]: '{}',
            [`${cloneDir}/package.json`]: JSON.stringify({ name: 'monorepo-root' }),
            [`${cloneDir}/.git/HEAD`]: 'ref',
          });
          return { stdout: '', stderr: '' };
        });
        vi.mocked(execa).mockImplementation(mockExec as never);

        const { cloneTemplate } = await import('./clone-template');
        await cloneTemplate({
          template: { ...subfolderTemplate, source: { ...subfolderTemplate.source, ref: 'main' } },
          projectName: 'test-project',
          targetDir: '/staging',
        });

        expect(mockExec).toHaveBeenLastCalledWith(
          'git',
          ['clone', '--depth', '1', '--branch', 'main', 'https://github.com/mastra-ai/mastra', cloneDir],
          { cwd: process.cwd() },
        );
        expect(cloneDir).toMatch(/^\/staging\/\.mastra-template-[^/]+\/repo$/);
        const fs = await import('node:fs/promises');
        expect((await fs.readdir('/staging/test-project')).sort()).toEqual(['package.json', 'src']);
        expect(JSON.parse(await fs.readFile('/staging/test-project/package.json', 'utf8'))).toEqual({
          name: 'test-project',
        });
        expect(await stagingEntries()).toEqual(['test-project']);
      });

      it('fails with the path name when the subfolder clones empty and removes all output', async () => {
        vol.mkdirSync('/staging', { recursive: true });
        degitState.clone.mockImplementationOnce(async () => {
          // degit succeeds but the wrong path produced nothing.
          vol.mkdirSync('/staging/test-project', { recursive: true });
        });
        const mockExec = vi.fn(async (_file: string, args: string[]) => {
          vol.fromJSON({ [`${args.at(-1)}/README.md`]: 'root' });
          return { stdout: '', stderr: '' };
        });
        vi.mocked(execa).mockImplementation(mockExec as never);

        const { cloneTemplate } = await import('./clone-template');
        await expect(
          cloneTemplate({ template: subfolderTemplate, projectName: 'test-project', targetDir: '/staging' }),
        ).rejects.toThrow('Template path "templates/template-agent-harness" was not found in mastra-ai/mastra');
        expect(await stagingEntries()).toEqual([]);
      });

      it('refuses a template path that is a symlink out of the clone', async () => {
        vol.mkdirSync('/staging', { recursive: true });
        vol.fromJSON({ '/outside/secret.txt': 'secret' });
        degitState.clone.mockRejectedValueOnce(new Error('degit failed'));
        const mockExec = vi.fn(async (_file: string, args: string[]) => {
          vol.mkdirSync(`${args.at(-1)}/templates`, { recursive: true });
          vol.symlinkSync('/outside', `${args.at(-1)}/templates/template-agent-harness`);
          return { stdout: '', stderr: '' };
        });
        vi.mocked(execa).mockImplementation(mockExec as never);

        const { cloneTemplate } = await import('./clone-template');
        await expect(
          cloneTemplate({ template: subfolderTemplate, projectName: 'test-project', targetDir: '/staging' }),
        ).rejects.toThrow('Template path "templates/template-agent-harness" was not found');
        expect(await stagingEntries()).toEqual([]);
      });

      it('removes the temporary clone when git clone fails', async () => {
        vol.mkdirSync('/staging', { recursive: true });
        degitState.clone.mockRejectedValueOnce(new Error('degit failed'));
        const mockExec = vi.fn(async (_file: string, args: string[]) => {
          vol.fromJSON({ [`${args.at(-1)}/partial`]: 'x' });
          throw new Error('Remote branch nope not found');
        });
        vi.mocked(execa).mockImplementation(mockExec as never);

        const { cloneTemplate } = await import('./clone-template');
        await expect(
          cloneTemplate({ template: subfolderTemplate, projectName: 'test-project', targetDir: '/staging' }),
        ).rejects.toThrow('Failed to clone repository: Remote branch nope not found');
        expect(await stagingEntries()).toEqual([]);
      });

      it('removes the temporary clone when cloning is aborted during git clone', async () => {
        vol.mkdirSync('/staging', { recursive: true });
        degitState.clone.mockRejectedValueOnce(new Error('degit failed'));
        const controller = new AbortController();
        const mockExec = vi.fn(async (_file: string, args: string[]) => {
          vol.fromJSON({ [`${args.at(-1)}/templates/template-agent-harness/package.json`]: '{}' });
          controller.abort();
          controller.signal.throwIfAborted();
        });
        vi.mocked(execa).mockImplementation(mockExec as never);

        const { cloneTemplate } = await import('./clone-template');
        await expect(
          cloneTemplate({
            template: subfolderTemplate,
            projectName: 'test-project',
            targetDir: '/staging',
            signal: controller.signal,
          }),
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(await stagingEntries()).toEqual([]);
      });
    });
  });

  describe('installDependencies', () => {
    it('should install dependencies with detected package manager', async () => {
      const mockExec = vi.fn().mockResolvedValue({ stdout: '', stderr: '' });
      vi.mocked(execa).mockImplementation(mockExec as never);

      const { installDependencies } = await import('./clone-template');
      await installDependencies('/test-project');

      // Should use the mocked getPackageManager which returns 'npm'
      expect(mockExec).toHaveBeenCalledWith('npm', ['install'], {
        cwd: '/test-project',
        timeout: undefined,
        killSignal: 'SIGTERM',
      });
    });

    it('should use provided package manager', async () => {
      const mockExec = vi.fn().mockResolvedValue({ stdout: '', stderr: '' });
      vi.mocked(execa).mockImplementation(mockExec as never);

      const { installDependencies } = await import('./clone-template');
      await installDependencies('/test-project', 'yarn');

      expect(mockExec).toHaveBeenCalledWith('yarn', ['install'], {
        cwd: '/test-project',
        timeout: undefined,
        killSignal: 'SIGTERM',
      });
    });

    it('suppresses spinner output when installing silently', async () => {
      const mockExec = vi.fn().mockResolvedValue({ stdout: '', stderr: '' });
      vi.mocked(execa).mockImplementation(mockExec as never);

      const { installDependencies } = await import('./clone-template');
      await installDependencies('/test-project', 'npm', undefined, undefined, true);

      expect(yoctoSpinner).not.toHaveBeenCalled();
    });

    it('passes an abort signal to dependency installation', async () => {
      const mockExec = vi.fn().mockResolvedValue({ stdout: '', stderr: '' });
      vi.mocked(execa).mockImplementation(mockExec as never);
      const controller = new AbortController();

      const { installDependencies } = await import('./clone-template');
      await installDependencies('/test-project', 'npm', 12_345, controller.signal);

      expect(mockExec).toHaveBeenCalledWith('npm', ['install'], {
        cwd: '/test-project',
        timeout: 12_345,
        killSignal: 'SIGTERM',
        cancelSignal: controller.signal,
      });
    });

    it('keeps abortable operations in control of process interruption', async () => {
      const mockExec = vi.fn().mockResolvedValue({ stdout: '', stderr: '' });
      vi.mocked(execa).mockImplementation(mockExec as never);
      const spinnerExitHandler = vi.fn();
      const spinner = {
        start: vi.fn(() => {
          process.once('SIGINT', spinnerExitHandler);
          process.once('SIGTERM', spinnerExitHandler);
          return spinner;
        }),
        success: vi.fn(),
        error: vi.fn(),
      };
      vi.mocked(yoctoSpinner).mockReturnValueOnce(spinner as never);
      const controller = new AbortController();

      const { installDependencies } = await import('./clone-template');
      await installDependencies('/test-project', 'npm', undefined, controller.signal);

      expect(process.listeners('SIGINT')).not.toContain(spinnerExitHandler);
      expect(process.listeners('SIGTERM')).not.toContain(spinnerExitHandler);
    });

    it('should detect yarn when getPackageManager returns yarn', async () => {
      const mockExec = vi.fn().mockResolvedValue({ stdout: '', stderr: '' });
      vi.mocked(execa).mockImplementation(mockExec as never);

      // Mock getPackageManager to return yarn
      const { getPackageManager } = await import('../commands/utils');
      vi.mocked(getPackageManager).mockReturnValueOnce('yarn');

      const { installDependencies } = await import('./clone-template');
      await installDependencies('/test-project');

      expect(mockExec).toHaveBeenCalledWith('yarn', ['install'], {
        cwd: '/test-project',
        timeout: undefined,
        killSignal: 'SIGTERM',
      });
    });

    it('should throw error if dependency installation fails', async () => {
      const mockExec = vi.fn().mockRejectedValue(new Error('Install failed'));
      vi.mocked(execa).mockImplementation(mockExec as never);

      const { installDependencies } = await import('./clone-template');

      await expect(installDependencies('/test-project')).rejects.toThrow('Install failed');
    });
  });
});
