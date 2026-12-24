// oxlint-disable-next-line mastra/import-order
import { describe, it, expect, vi, afterEach } from 'vitest';

const degitState = vi.hoisted(() => ({ degit: vi.fn() }));
vi.mock('degit', () => ({ default: degitState.degit }));

import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

describe.skipIf(process.platform === 'win32')('clone-template git cancellation', () => {
  const originalPath = process.env.PATH;
  let tempDir: string | undefined;

  afterEach(async () => {
    process.env.PATH = originalPath;
    delete process.env.FAKE_GIT_PID_FILE;
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
    vi.resetAllMocks();
  });

  it('kills the git process group and its descendants when aborted', async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'clone-template-git-process-'));
    const binDir = path.join(tempDir, 'bin');
    const pidFile = path.join(tempDir, 'descendant.pid');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(binDir);
    await writeFile(
      path.join(binDir, 'git'),
      `#!/bin/sh
dest=""
for arg in "$@"; do dest="$arg"; done
mkdir -p "$dest"
printf '{"name":"template"}' > "$dest/package.json"
sleep 60 &
child=$!
printf '%s' "$child" > "$FAKE_GIT_PID_FILE"
wait "$child"
`,
    );
    await chmod(path.join(binDir, 'git'), 0o755);
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ''}`;
    process.env.FAKE_GIT_PID_FILE = pidFile;

    const controller = new AbortController();
    degitState.degit.mockImplementationOnce(() => {
      const instance = {
        git: undefined as
          | {
              clone: (
                repo: { url: string; ssh: string; transport: 'https'; ref: string },
                destination: string,
              ) => Promise<void>;
            }
          | undefined,
        getGitClient: async () => ({ fetchRefs: vi.fn(), clone: vi.fn() }),
        clone: async (targetPath: string) => {
          await instance.git?.clone(
            { url: 'https://github.com/mastra-ai/template-test', ssh: '', transport: 'https', ref: 'main' },
            targetPath,
          );
        },
      };
      return instance;
    });

    const { cloneTemplate } = await import('./clone-template');
    const clonePromise = cloneTemplate({
      template: {
        githubUrl: 'https://github.com/mastra-ai/template-test',
        title: 'Test Template',
        slug: 'template-test',
        agents: [],
        mcp: [],
        tools: [],
        networks: [],
        workflows: [],
      },
      projectName: 'test-project',
      targetDir: tempDir,
      signal: controller.signal,
      silent: true,
    });

    let descendantPid: number | undefined;
    await vi.waitFor(async () => {
      const value = await readFile(pidFile, 'utf8').catch(() => '');
      expect(value).not.toBe('');
      descendantPid = Number(value);
    });

    controller.abort();

    await expect(clonePromise).rejects.toMatchObject({ name: 'AbortError' });

    await vi.waitFor(
      () => {
        try {
          process.kill(descendantPid!, 0);
          throw new Error('descendant still running');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      },
      { timeout: 5000 },
    );
  }, 15000);
});
