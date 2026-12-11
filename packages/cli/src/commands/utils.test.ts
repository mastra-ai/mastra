import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('execa', () => ({
  execa: vi.fn(),
}));

vi.mock('fs-extra', () => ({
  default: {
    readJSON: vi.fn(),
  },
}));

vi.mock('node:url', () => ({
  fileURLToPath: vi.fn(() => '/mock/path/to/package.json'),
}));

describe('getVersionTag', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.resetModules();
  });

  test.each([
    ['returns "beta" when CLI version matches beta dist-tag', '1.0.0-beta.5', 'beta'],
    ['returns "latest" when CLI version matches latest dist-tag', '0.18.6', 'latest'],
  ] as const)('%s', async (_title, version, expected) => {
    const { execa } = await import('execa');
    const fsExtra = (await import('fs-extra')).default;

    vi.mocked(fsExtra.readJSON).mockResolvedValue({ version });
    vi.mocked(execa).mockResolvedValue({
      stdout: 'beta: 1.0.0-beta.5\nlatest: 0.18.6',
      stderr: '',
      command: '',
      escapedCommand: '',
      exitCode: 0,
      failed: false,
      timedOut: false,
      killed: false,
    } as any);

    const { getVersionTag } = await import('./utils');
    const tag = await getVersionTag();

    expect(tag).toBe(expected);
  });

  test('returns undefined when version does not match any dist-tag', async () => {
    const { execa } = await import('execa');
    const fsExtra = (await import('fs-extra')).default;

    vi.mocked(fsExtra.readJSON).mockResolvedValue({ version: '0.0.0-local' });
    vi.mocked(execa).mockResolvedValue({
      stdout: 'beta: 1.0.0-beta.5\nlatest: 0.18.6',
      stderr: '',
      command: '',
      escapedCommand: '',
      exitCode: 0,
      failed: false,
      timedOut: false,
      killed: false,
    } as any);

    const { getVersionTag } = await import('./utils');
    const tag = await getVersionTag();

    expect(tag).toBeUndefined();
  });

  test('returns undefined when npm command fails', async () => {
    const { execa } = await import('execa');
    const fsExtra = (await import('fs-extra')).default;

    vi.mocked(fsExtra.readJSON).mockResolvedValue({ version: '1.0.0-beta.5' });
    vi.mocked(execa).mockRejectedValue(new Error('npm command failed'));

    const { getVersionTag } = await import('./utils');
    const tag = await getVersionTag();

    expect(tag).toBeUndefined();
  });

  test('returns undefined when package.json cannot be read', async () => {
    const fsExtra = (await import('fs-extra')).default;

    vi.mocked(fsExtra.readJSON).mockRejectedValue(new Error('File not found'));

    const { getVersionTag } = await import('./utils');
    const tag = await getVersionTag();

    expect(tag).toBeUndefined();
  });

  test('uses an explicitly supplied version without resolving package metadata', async () => {
    const { execa } = await import('execa');
    const fsExtra = (await import('fs-extra')).default;
    vi.mocked(execa).mockResolvedValue({ stdout: 'snapshot: 1.2.3-snapshot.4' } as any);

    const { getVersionTag } = await import('./utils');
    const tag = await getVersionTag('1.2.3-snapshot.4');

    expect(tag).toBe('snapshot');
    expect(fsExtra.readJSON).not.toHaveBeenCalled();
    expect(execa).toHaveBeenCalledWith('npm', ['dist-tag', 'ls', 'mastra'], expect.any(Object));
  });

  test('warns and falls back to latest when explicit create version lookup fails', async () => {
    const { execa } = await import('execa');
    vi.mocked(execa).mockRejectedValue(new Error('registry unavailable'));
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { getVersionTag } = await import('./utils');
    const tag = await getVersionTag('1.2.3');

    expect(tag).toBe('latest');
    expect(consoleSpy).toHaveBeenCalledWith('We could not resolve the mastra version tag, falling back to "latest"');
  });
});

describe('gitInit', () => {
  test('initializes the repository, stages files, and creates the initial commit', async () => {
    vi.resetAllMocks();
    vi.resetModules();
    const { execa } = await import('execa');
    vi.mocked(execa).mockResolvedValue({} as any);
    const { gitInit } = await import('./utils');

    await gitInit({ cwd: '/project' });

    expect(execa).toHaveBeenNthCalledWith(1, 'git', ['init'], { cwd: '/project', stdio: 'ignore' });
    expect(execa).toHaveBeenNthCalledWith(2, 'git', ['add', '-A'], { cwd: '/project', stdio: 'ignore' });
    expect(execa).toHaveBeenNthCalledWith(
      3,
      'git',
      [
        'commit',
        '-m',
        'Initial commit from Mastra',
        '--author="dane-ai-mastra[bot] <dane-ai-mastra[bot]@users.noreply.github.com>"',
      ],
      { cwd: '/project', stdio: 'ignore' },
    );
  });
});

describe('getSourceMapNodeArgs', () => {
  // A CLI flag would override `--no-enable-source-maps` set in NODE_OPTIONS.
  test('leaves the choice to NODE_OPTIONS when it already sets the flag', async () => {
    const { getSourceMapNodeArgs } = await import('./utils');

    expect(getSourceMapNodeArgs(true, '--max-old-space-size=4096 --no-enable-source-maps')).toEqual([]);
    expect(getSourceMapNodeArgs(true, '--no-enable_source_maps')).toEqual([]);
    expect(getSourceMapNodeArgs(true, '--max-old-space-size=4096')).toEqual(['--enable-source-maps']);
  });
});

describe('wrapAction', () => {
  // A @mastra/client-js error: its message is the whole response body, its body says why.
  function clientError(body: unknown) {
    return Object.assign(new Error(`HTTP error! status: 404 - ${JSON.stringify(body)}`), {
      name: 'MastraClientError',
      status: 404,
      body,
    });
  }

  async function printed(error: Error) {
    const { wrapAction } = await import('./utils');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exited = new Promise<void>(resolve => {
      vi.spyOn(process, 'exit').mockImplementation(() => {
        resolve();
        return undefined as never;
      });
    });
    wrapAction(async () => Promise.reject(error))();
    await exited;
    const line = logged.mock.calls[0]?.[0];
    vi.restoreAllMocks();
    return line;
  }

  test('prints the reason the server gave, skipping blank fields', async () => {
    expect(await printed(clientError({ detail: 'Thread not found' }))).toBe('Error: Thread not found (HTTP 404)');
    expect(await printed(clientError({ detail: '  ', message: '', error: 'Agent not found' }))).toBe(
      'Error: Agent not found (HTTP 404)',
    );
    expect(await printed(clientError({ detail: ' ' }))).toBe('Error: HTTP error! status: 404 - {"detail":" "}');
  });
});
