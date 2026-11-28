import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { observeChild, withinFixtureDeadline } from './child-process.ts';
import { until } from './workflow-runtime.ts';

/** The CLI maps PORT=0 to a default port. Retry only a confirmed collision on the requested listener. */
export async function startDevLauncher(cwd: string, env: NodeJS.ProcessEnv) {
  for (let attempt = 1; ; attempt++) {
    const reservation = createServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const address = reservation.address();
    assert.ok(address && typeof address !== 'string');
    const port = address.port;
    await new Promise<void>((resolve, reject) => reservation.close(error => (error ? reject(error) : resolve())));
    const child = spawn('npm', ['run', 'dev'], {
      cwd,
      env: { ...env, PORT: String(port) },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => (output += chunk));
    child.stderr.on('data', chunk => (output += chunk));
    const { closed, checkError } = observeChild(child, 'Mastra dev launcher');
    let stopped = false;
    const stop = async (signal: NodeJS.Signals = 'SIGTERM') => {
      if (stopped) return;
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, signal);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
      await withinFixtureDeadline(closed, 'Mastra dev launcher to close');
      stopped = true;
      checkError();
    };
    const base = `http://127.0.0.1:${port}`;
    const collision = new RegExp(`listen EADDRINUSE[^\\n]*:${port}\\b`);
    try {
      await until(
        async () => {
          checkError();
          if (collision.test(output)) throw new Error('Mastra HTTP port is already in use');
          assert.equal(child.exitCode, null, output);
          assert.equal(child.signalCode, null, output);
          // Only probe after this launcher confirms its own server bound the port.
          if (!output.includes('Mastra dev server started')) return false;
          return (
            (await fetch(base + '/health', { signal: AbortSignal.timeout(500) }).catch(() => undefined))?.status === 200
          );
        },
        ready => ready,
        60_000,
      );
      return {
        base,
        stop,
        get output() {
          return output;
        },
      };
    } catch (error) {
      await stop('SIGKILL');
      if (attempt >= 3 || !collision.test(output)) throw error;
    }
  }
}
