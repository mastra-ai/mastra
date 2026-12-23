import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveMastraPackageVersions } from './version-resolver';

vi.mock('execa');

const mockedExeca = vi.mocked(execa);

const REGISTRY_ENV_NAMES = [
  'pnpm_config_registry',
  'PNPM_CONFIG_REGISTRY',
  'npm_config_registry',
  'NPM_CONFIG_REGISTRY',
] as const;

const savedRegistryEnv = new Map<string, string | undefined>();

beforeEach(() => {
  mockedExeca.mockReset();
  for (const name of REGISTRY_ENV_NAMES) {
    savedRegistryEnv.set(name, process.env[name]);
    delete process.env[name];
  }
});

afterEach(() => {
  for (const name of REGISTRY_ENV_NAMES) {
    const value = savedRegistryEnv.get(name);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe('resolveMastraPackageVersions', () => {
  it('resolves independent exact versions for packages with different numbering', async () => {
    mockedExeca.mockImplementation(((_cmd: string, args: string[]) => {
      const pkg = args?.[1];
      if (pkg === '@mastra/core') return Promise.resolve({ stdout: '1.55.0-alpha.0\n' }) as never;
      if (pkg === 'mastra') return Promise.resolve({ stdout: '1.21.0-alpha.0\n' }) as never;
      if (pkg === '@mastra/libsql') return Promise.resolve({ stdout: '1.18.0-alpha.1\n' }) as never;
      return Promise.reject(new Error('unexpected')) as never;
    }) as never);

    const result = await resolveMastraPackageVersions(['mastra', '@mastra/core', '@mastra/libsql'], 'alpha');

    expect(result).toEqual({
      '@mastra/core': '1.55.0-alpha.0',
      '@mastra/libsql': '1.18.0-alpha.1',
      mastra: '1.21.0-alpha.0',
    });
  });

  it('dedupes and sorts package requests deterministically', async () => {
    const calls: string[] = [];
    mockedExeca.mockImplementation(((_cmd: string, args: string[]) => {
      const pkg = args?.[1];
      calls.push(pkg);
      return Promise.resolve({ stdout: '1.0.0\n' }) as never;
    }) as never);

    await resolveMastraPackageVersions(['mastra', '@mastra/core', 'mastra', '@mastra/core'], 'latest');

    expect(calls).toEqual(['@mastra/core', 'mastra']);
  });

  it('returns an empty map without invoking npm for an empty package set', async () => {
    const result = await resolveMastraPackageVersions([], 'latest');

    expect(result).toEqual({});
    expect(mockedExeca).not.toHaveBeenCalled();
  });

  it('returns undefined when a dist-tag lookup command rejects', async () => {
    mockedExeca.mockRejectedValue(new Error('npm error') as never);

    const result = await resolveMastraPackageVersions(['mastra'], 'alpha');

    expect(result).toBeUndefined();
  });

  it('returns undefined when the dist-tag output is empty', async () => {
    mockedExeca.mockResolvedValue({ stdout: '\n' } as never);

    const result = await resolveMastraPackageVersions(['mastra'], 'alpha');

    expect(result).toBeUndefined();
  });

  it('fails the complete operation when only a subset resolves', async () => {
    let callCount = 0;
    mockedExeca.mockImplementation((() => {
      callCount++;
      if (callCount === 1) return Promise.resolve({ stdout: '1.0.0\n' }) as never;
      return Promise.reject(new Error('npm error')) as never;
    }) as never);

    const result = await resolveMastraPackageVersions(['@mastra/core', 'mastra'], 'alpha');

    expect(result).toBeUndefined();
  });

  it.each([
    ['accepts a valid exact stable version', '1.50.2\n', 'latest', '1.50.2'],
    ['accepts a valid exact prerelease version', '1.55.0-alpha.0\n', 'alpha', '1.55.0-alpha.0'],
  ] as const)('%s', async (_title, stdout, input, value) => {
    mockedExeca.mockResolvedValue({ stdout } as never);

    const result = await resolveMastraPackageVersions(['@mastra/core'], input);

    expect(result).toEqual({ '@mastra/core': value });
  });

  const invalidValues: Array<[string, string]> = [
    ['a dist-tag name', 'latest'],
    ['a caret range', '^1.2.3'],
    ['a tilde range', '~1.2.3'],
    ['a noncanonical version', 'v1.2.3'],
    ['invalid semver', 'not-a-version'],
    ['an x-range', '1.x'],
    ['empty string', ''],
    ['npm diagnostic text', 'npm ERR! code E404\nnpm ERR! 404 Not Found'],
    ['multiline output', '1.2.3\n1.2.4'],
    ['whitespace-only', '   '],
  ];

  for (const [description, value] of invalidValues) {
    it(`rejects ${description}`, async () => {
      mockedExeca.mockResolvedValue({ stdout: `${value}\n` } as never);

      const result = await resolveMastraPackageVersions(['mastra'], 'alpha');

      expect(result).toBeUndefined();
    });
  }

  describe('pnpm_config_registry forwarding', () => {
    it('forwards pnpm_config_registry to both npm_config_registry and NPM_CONFIG_REGISTRY in the spawned child process', async () => {
      const { execa: realExeca } = await vi.importActual<typeof import('execa')>('execa');
      const previewRegistry = 'https://us-central1-npm.pkg.dev/mastra-cloud/mastra-npm-virtual/';
      process.env.pnpm_config_registry = previewRegistry;
      process.env.NPM_CONFIG_REGISTRY = 'https://registry.npmjs.org/';
      let childEnv: { lower?: string; upper?: string } | undefined;

      mockedExeca.mockImplementationOnce((async (_cmd: string, _args: string[], options?: Record<string, unknown>) => {
        const { stdout } = await realExeca(
          process.execPath,
          [
            '-e',
            'console.log(JSON.stringify({ lower: process.env.npm_config_registry, upper: process.env.NPM_CONFIG_REGISTRY }))',
          ],
          options,
        );
        childEnv = JSON.parse(stdout);
        return { stdout: '0.0.0-snap-20261207151247\n' };
      }) as never);

      const result = await resolveMastraPackageVersions(['@mastra/core'], 'snap');

      expect(result).toEqual({ '@mastra/core': '0.0.0-snap-20261207151247' });
      expect(childEnv).toEqual({ lower: previewRegistry, upper: previewRegistry });
    });
  });
});
