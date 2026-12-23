import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { MastraError } from '@mastra/core/error';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const logged = vi.hoisted(() => ({ error: [] as Array<[string, unknown]> }));
const platformDeployer = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock('../../utils/logger', () => ({
  createLogger: () => ({
    info: () => {},
    warn: () => {},
    debug: () => {},
    error: (message: string, details: unknown) => logged.error.push([message, details]),
  }),
}));

vi.mock('@mastra/deployer', async importOriginal => ({
  ...(await importOriginal<typeof import('@mastra/deployer')>()),
  getDeployer: async () => platformDeployer.current,
}));

// Stand-in for the MastraError copy that @mastra/deployer bundles: same shape, different class.
class BundledMastraError extends Error {
  readonly id = 'DEPLOYER_BUNDLER_ANALYZE_FAILED';
  readonly domain = 'DEPLOYER';
  readonly category = 'SYSTEM';
  readonly details = { file: 'src/mastra/index.ts' };

  toJSONDetails() {
    return { message: this.message, domain: this.domain, category: this.category, details: this.details };
  }
}

describe('build', () => {
  let rootDir: string;

  beforeEach(async () => {
    logged.error = [];
    rootDir = await mkdtemp(join(tmpdir(), 'mastra-cli-build-'));
    await mkdir(join(rootDir, 'src', 'mastra'), { recursive: true });
    await writeFile(join(rootDir, 'package.json'), JSON.stringify({ name: 'app', type: 'module' }));
    await writeFile(join(rootDir, 'src', 'mastra', 'index.ts'), 'export const mastra = {};\n');
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(rootDir, { recursive: true, force: true });
  });

  it('logs structured details for a MastraError from a different copy of the error class', async () => {
    const error = new BundledMastraError('Failed to analyze Mastra application: boom');
    expect(error).not.toBeInstanceOf(MastraError);
    platformDeployer.current = {
      __setLogger: () => {},
      getAllToolPaths: () => [],
      prepare: async () => {
        throw error;
      },
    };

    const { build } = await import('./build');
    await build({ root: rootDir, debug: false });

    expect(logged.error).toEqual([
      [
        'Failed to analyze Mastra application: boom',
        { domain: 'DEPLOYER', category: 'SYSTEM', details: { file: 'src/mastra/index.ts' } },
      ],
    ]);
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  it('falls back to the generic message for plain errors', async () => {
    platformDeployer.current = {
      __setLogger: () => {},
      getAllToolPaths: () => [],
      prepare: async () => {
        throw new Error('disk full');
      },
    };

    const { build } = await import('./build');
    await build({ root: rootDir, debug: false });

    expect(logged.error).toHaveLength(1);
    expect(logged.error[0]![0]).toBe('Mastra Build failed: disk full');
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  it('ships the resolved Mastra package versions with the build output', async () => {
    await writeFile(
      join(rootDir, 'package.json'),
      JSON.stringify({ name: 'app', type: 'module', dependencies: { '@mastra/example-pkg': '1.2.3', zod: '^3.0.0' } }),
    );
    platformDeployer.current = {
      __setLogger: () => {},
      getAllToolPaths: () => [],
      prepare: async (outputDirectory: string) => mkdir(join(outputDirectory, 'output'), { recursive: true }),
      bundle: async () => {},
    };

    const { build } = await import('./build');
    await build({ root: rootDir, debug: false });

    expect(logged.error).toEqual([]);
    const manifest = JSON.parse(await readFile(join(rootDir, '.mastra', 'output', 'mastra-packages.json'), 'utf-8'));
    expect(manifest).toEqual([{ name: '@mastra/example-pkg', version: '1.2.3' }]);
  });

  describe('platform-specific --dir resolution', () => {
    type PathImplementation = Pick<typeof import('node:path'), 'join' | 'resolve' | 'isAbsolute'>;

    async function loadBuild(implementation: PathImplementation) {
      vi.resetModules();
      vi.doMock('node:path', async importOriginal => {
        const actual = await importOriginal<typeof import('node:path')>();
        return {
          ...actual,
          join: implementation.join,
          resolve: implementation.resolve,
          isAbsolute: implementation.isAbsolute,
        };
      });
      vi.doMock('../../utils/mastra-packages', () => ({
        getMastraPackages: vi.fn().mockResolvedValue([]),
        writeMastraPackagesManifest: vi.fn(),
      }));
      vi.doMock('../../utils/check-peer-deps', () => ({
        checkMastraPeerDeps: vi.fn().mockResolvedValue(undefined),
        logPeerDepWarnings: vi.fn(),
      }));
      vi.doMock('./guard-live-dev-server', () => ({
        guardAgainstLiveDevServer: vi.fn(),
        prepareWithLiveDevGuard: vi.fn(),
      }));
      vi.doMock('../../utils/find-mastra-entry', () => ({
        findMastraEntryFile: vi.fn((dir: string) => implementation.join(dir, 'index.ts')),
      }));
      vi.doMock('@mastra/deployer/build', () => ({
        analyzeEntryProjectType: vi.fn().mockResolvedValue(undefined),
        prepareFsAgentsEntry: vi.fn().mockImplementation(async (_dir: string, entryFile: string) => ({
          entryFile,
          standalone: false,
          toolPaths: [],
          agentCount: 0,
        })),
        writeFsAgentsEntry: vi.fn(),
        mirrorFsAgentWorkspaces: vi.fn(),
      }));
      return import('./build');
    }

    afterEach(() => {
      vi.doUnmock('node:path');
      vi.doUnmock('../../utils/mastra-packages');
      vi.doUnmock('../../utils/check-peer-deps');
      vi.doUnmock('./guard-live-dev-server');
      vi.doUnmock('../../utils/find-mastra-entry');
      vi.doUnmock('@mastra/deployer/build');
      vi.resetModules();
    });

    const pathCases: Array<{
      name: string;
      implementation: PathImplementation;
      base: string;
      cases: Array<[string, string]>;
    }> = [
      {
        name: 'POSIX paths',
        implementation: posix,
        base: '/workspace/project',
        cases: [
          ['src/mastra', '/workspace/project/src/mastra'],
          ['/opt/mastra', '/opt/mastra'],
        ],
      },
      {
        name: 'Windows paths',
        implementation: win32,
        base: 'C:\\project',
        cases: [
          ['src\\mastra', 'C:\\project\\src\\mastra'],
          ['C:\\project\\src\\mastra', 'C:\\project\\src\\mastra'],
          ['D:\\other\\mastra', 'D:\\other\\mastra'],
          ['\\\\server\\share\\mastra', '\\\\server\\share\\mastra'],
        ],
      },
    ];

    for (const { name, implementation, base, cases } of pathCases) {
      describe(name, () => {
        for (const [dir, expected] of cases) {
          it(`passes ${dir} to tool discovery unchanged when required`, async () => {
            const sentinel = new Error('stop after tool discovery');
            const getAllToolPaths = vi.fn((_mastraDir: string) => {
              throw sentinel;
            });
            platformDeployer.current = {
              __setLogger: vi.fn(),
              getAllToolPaths,
            };

            const { build } = await loadBuild(implementation);
            await build({ root: base, dir, debug: false });

            expect(getAllToolPaths).toHaveBeenCalledOnce();
            expect(getAllToolPaths.mock.calls[0]?.[0]).toBe(expected);
          });
        }
      });
    }
  });
});
