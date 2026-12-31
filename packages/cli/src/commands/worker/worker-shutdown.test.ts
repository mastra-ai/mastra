import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import getPort from 'get-port';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getWorkerEntry } from './WorkerBundler';

// The real worker entry and shutdown code run in a real process. Only the Mastra
// instance is scripted, so a test can hold a run open or make startup fail.
// The monorepo E2E suite covers a built worker with a real Mastra instance.
const mastraSource = `
  const settings = JSON.parse(process.env.SERVER_SETTINGS);
  const log = message => process.stdout.write(message + '\\n');
  const slowStart = process.env.SLOW_START === 'true';
  let finishRun;
  let failStart;
  let shuttingDown = false;
  const run = new Promise(resolve => (finishRun = resolve));

  export const mastra = {
    get __shuttingDown() {
      return shuttingDown;
    },
    getServer: () => settings,
    getLogger: () => ({ info() {}, warn: log, error: (message, { error }) => log(message + ': ' + error.message) }),
    async startWorkers() {
      log('starting');
      if (slowStart) await new Promise((_, reject) => (failStart = reject));
      log('run started');
    },
    async stopWorkers() {
      log('workers stopped');
    },
    async shutdown(options) {
      shuttingDown = true;
      log('shutdown ' + JSON.stringify(options));
      // Like closing storage while startWorkers() still reads from it.
      failStart?.(new Error('storage closed'));
      await run;
      log('shutdown finished');
    },
  };

  if (settings.handleShutdownSignals === false) {
    process.once('SIGTERM', async () => {
      await mastra.shutdown({ drainTimeout: 1 });
      process.exit(0);
    });
  }

  process.stdin.on('data', data => {
    const message = data.toString().trim();
    if (message === 'finish run') finishRun();
    // Windows can't deliver SIGTERM to another process, it only kills it.
    if (message === 'SIGTERM') process.emit('SIGTERM', 'SIGTERM');
  });
`;

describe('worker process on SIGTERM', () => {
  let dir: string;
  let port: number;
  let worker: ChildProcess | undefined;
  let output: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mastra-worker-shutdown-'));
    port = await getPort();
    output = '';

    const shutdownSource = await readFile(
      new URL('../../../../deployer/src/server/shutdown.ts', import.meta.url),
      'utf-8',
    );
    await writeFile(join(dir, 'mastra.mjs'), mastraSource);
    await writeFile(join(dir, 'shutdown.mjs'), stripTypeScriptTypes(shutdownSource));
    await writeFile(
      join(dir, 'worker.mjs'),
      getWorkerEntry().replace('#mastra', './mastra.mjs').replace('#server/shutdown', './shutdown.mjs'),
    );
  });

  afterEach(async () => {
    if (worker && worker.exitCode === null && worker.signalCode === null) {
      const exited = once(worker, 'exit');
      worker.kill('SIGKILL');
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  });

  function startWorker(settings: Record<string, unknown> = {}, env: Record<string, string> = {}) {
    worker = spawn(process.execPath, ['worker.mjs'], {
      cwd: dir,
      env: { ...process.env, PORT: String(port), SERVER_SETTINGS: JSON.stringify(settings), ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    worker.stdout!.on('data', data => (output += data));
    worker.stderr!.on('data', data => (output += data));
    return { worker, exit: once(worker, 'exit') };
  }

  function sendSigterm(target: ChildProcess) {
    if (process.platform === 'win32') target.stdin!.write('SIGTERM');
    else target.kill('SIGTERM');
  }

  const waitForOutput = (text: string) => vi.waitFor(() => expect(output).toContain(text), { timeout: 4_000 });

  it('lets the current run finish and shuts Mastra down with the server drain settings', async () => {
    const { worker, exit } = startWorker({ drainTimeout: 20_000, drain: 'run' });
    await waitForOutput('[mastra] Workers started');

    sendSigterm(worker);
    await waitForOutput('shutdown {"drainTimeout":20000,"drain":"run"}');
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    expect(health.status).toBe(503);
    await expect(health.json()).resolves.toEqual({ status: 'stopping' });

    worker.stdin!.write('finish run');
    await expect(exit).resolves.toEqual([0, null]);
    expect(output).toContain('shutdown finished');
  });

  it.each([
    { handler: 'the built-in handler', settings: {} },
    { handler: 'your own handler', settings: { handleShutdownSignals: false } },
  ])('finishes shutting down with $handler when startup fails meanwhile, and logs why', async ({ settings }) => {
    const { worker, exit } = startWorker(settings, { SLOW_START: 'true' });
    await waitForOutput('starting');

    sendSigterm(worker);
    await waitForOutput('Workers failed to start: storage closed');
    worker.stdin!.write('finish run');

    await expect(exit).resolves.toEqual([0, null]);
    expect(output).toContain('shutdown finished');
    expect(output).not.toContain('[mastra] Workers started');
  });

  it('leaves the signal to the app when server.handleShutdownSignals is false', async () => {
    const { worker, exit } = startWorker({ handleShutdownSignals: false });
    await waitForOutput('[mastra] Workers started');

    sendSigterm(worker);
    await waitForOutput('shutdown {"drainTimeout":1}');
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    expect(health.status).toBe(503);
    await expect(health.json()).resolves.toEqual({ status: 'stopping' });
    worker.stdin!.write('finish run');

    await expect(exit).resolves.toEqual([0, null]);
    // A second call would come from the worker's own handler.
    expect(output.match(/^shutdown \{/gm)).toHaveLength(1);
    expect(output).toContain('shutdown finished');
  });
});
