import { spawn, spawnSync } from 'node:child_process';
import { describe, it, expect } from 'vitest';
import { VercelSandboxProcessManager } from './process-manager';
import type { VercelSandbox } from './index';

const hasSetsid = spawnSync('setsid', ['-w', 'true']).status === 0;

/** Runs sandbox commands as local processes. Like the SDK, `kill()` signals only the command's own process. */
async function runCommand(params: { cmd: string; args: string[]; detached?: boolean }) {
  const child = spawn(params.cmd, params.args, { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise<{ exitCode: number }>(resolve =>
    child.on('exit', code => resolve({ exitCode: code ?? 137 })),
  );
  const command = {
    cmdId: String(child.pid),
    kill: async () => void child.kill('SIGKILL'),
    wait: () => exited,
    async *logs() {
      for await (const data of child.stdout) yield { stream: 'stdout' as const, data: String(data) };
    },
  };
  if (!params.detached) await exited;
  return command;
}

function createManager() {
  const pm = new VercelSandboxProcessManager();
  pm.sandbox = {
    ensureRunning: async () => {},
    getEnv: () => ({}),
    sandbox: { runCommand },
  } as unknown as VercelSandbox;
  return pm;
}

function isRunning(pid: number) {
  // A killed process can stay as a zombie until its parent collects it.
  const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)])
    .stdout.toString()
    .trim();
  return state !== '' && !state.startsWith('Z');
}

// Prints the pid of a background child, then keeps a pipeline open.
const COMMAND = 'sleep 30 & echo $!; sleep 30 | cat';

describe.skipIf(!hasSetsid)('VercelSandboxProcessManager child processes (#34111)', () => {
  it('kill() stops the child processes of a command', async () => {
    const handle = await createManager().spawn(COMMAND);
    await expect.poll(() => handle.stdout).toMatch(/\d+\n/);
    const childPid = Number(handle.stdout);
    expect(isRunning(childPid)).toBe(true);

    await handle.kill();

    expect(await handle.wait()).toMatchObject({ exitCode: 137, killed: true });
    await expect.poll(() => isRunning(childPid)).toBe(false);
  });

  it('a timeout stops the child processes of a command', async () => {
    const handle = await createManager().spawn(COMMAND, { timeout: 500 });

    expect(await handle.wait()).toMatchObject({ exitCode: 124, timedOut: true });
    await expect.poll(() => isRunning(Number(handle.stdout))).toBe(false);
  });

  it('passes on output and the exit code', async () => {
    const handle = await createManager().spawn(`echo "it's $((1 + 1))"; exit 3`);

    expect(await handle.wait()).toMatchObject({ exitCode: 3, stdout: "it's 2\n" });
  });
});
