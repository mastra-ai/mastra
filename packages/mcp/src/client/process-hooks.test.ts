import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
const hostScript = fileURLToPath(new URL('../__fixtures__/graceful-shutdown-host.ts', import.meta.url));
const lifecycleHostScript = fileURLToPath(new URL('../__fixtures__/process-hook-lifecycle-host.ts', import.meta.url));
const managedHostScript = fileURLToPath(new URL('../__fixtures__/managed-lifecycle-host.ts', import.meta.url));
const connectFirstHostScript = fileURLToPath(new URL('../__fixtures__/connect-first-managed-host.ts', import.meta.url));
const mastraShutdownHostScript = fileURLToPath(new URL('../__fixtures__/mastra-shutdown-host.ts', import.meta.url));

const countedEvents = ['beforeExit', 'SIGINT', 'SIGTERM', 'SIGHUP', 'exit', 'message'] as const;
type ListenerCounts = Record<string, number>;

/** Reads a listener-count payload the host printed behind a `host: counts <stage> ` prefix. */
function hostCounts(stdout: string, stage: string): ListenerCounts {
  const prefix = `host: counts ${stage} `;
  const line = stdout.split('\n').find(candidate => candidate.startsWith(prefix));
  expect(line, `the host printed no "${prefix}" line`).toBeDefined();
  return JSON.parse((line ?? '').slice(prefix.length)) as ListenerCounts;
}

/** Every counted event has one more listener than the baseline. */
function oneMoreThan(baseline: ListenerCounts): ListenerCounts {
  return Object.fromEntries(countedEvents.map(event => [event, baseline[event] + 1]));
}

// Run node directly: the tsx CLI would intercept the signal before the host sees it.
async function signalHost({
  hooks,
  disconnectFirst = false,
  signal = 'SIGTERM',
}: {
  hooks: 'true' | 'false' | 'default';
  disconnectFirst?: boolean;
  signal?: NodeJS.Signals;
}) {
  const host = spawn(process.execPath, ['--import', 'tsx', hostScript, hooks, String(disconnectFirst), signal], {
    cwd: packageRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  host.stderr.on('data', chunk => {
    stderr += String(chunk);
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    host.once('error', reject);
    host.once('close', (code, signal) => resolve({ code, signal }));
  });
  const run = async () => {
    await new Promise<void>((resolve, reject) => {
      host.stdout.on('data', chunk => {
        stdout += String(chunk);
        if (stdout.includes('host: READY')) resolve();
      });
      void exited.then(() => reject(new Error(`Host exited before READY: ${stdout}\n${stderr}`)), reject);
    });
    host.kill(signal);
    return { ...(await exited), stdout, stderr };
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Host timed out: ${stdout}\n${stderr}`)), 15000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    host.kill('SIGKILL');
    await exited;
  }
}

/** Runs a host that steps two clients through connects and disconnects, printing counts after each. */
async function runLifecycleHost(mode: 'both' | 'mixed') {
  const host = spawn(process.execPath, ['--import', 'tsx', lifecycleHostScript, mode], {
    cwd: packageRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  host.stdout.on('data', chunk => {
    stdout += String(chunk);
  });
  host.stderr.on('data', chunk => {
    stderr += String(chunk);
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    host.once('error', reject);
    host.once('close', code => resolve(code));
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    const code = await Promise.race([
      exited,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Lifecycle host timed out: ${stdout}\n${stderr}`)), 30000);
      }),
    ]);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
    host.kill('SIGKILL');
    await exited;
  }
}

// Signals must reach a real process: listener mocks miss the process-wide hooks (#27478).
describe.skipIf(process.platform === 'win32')('MCPClient process hooks and host shutdown', () => {
  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] satisfies NodeJS.Signals[])(
    'lets the host finish awaited cleanup on %s with hooks disabled',
    async signal => {
      const result = await signalHost({ hooks: 'false', signal });
      expect(result.stdout).toContain('host: starting cleanup');
      expect(result.stdout).toContain('host: cleanup finished');
      expect(result.code).toBe(0);
      expect(result.signal).toBeNull();
    },
    20000,
  );

  it('still lets the host finish when disconnected before SIGTERM', async () => {
    const result = await signalHost({ hooks: 'false', disconnectFirst: true });
    expect(result.stdout).toContain('host: cleanup finished');
    expect(result.code).toBe(0);
  }, 20000);

  it.each(['default', 'true'] as const)(
    'preserves %s SIGTERM exit behavior',
    async hooks => {
      const result = await signalHost({ hooks });
      expect(result.stdout).toContain('host: starting cleanup');
      expect(result.stdout).not.toContain('host: cleanup finished');
      expect(result.code).toBe(143);
      expect(result.signal).toBeNull();
    },
    20000,
  );

  it('installs exactly one MCP-owned listener per process event with the default hooks', async () => {
    const result = await signalHost({ hooks: 'default' });
    const before = hostCounts(result.stdout, 'before');
    const connected = hostCounts(result.stdout, 'connected');

    // The first client installs one listener per event; a duplicate — an extra SIGTERM listener
    // added alongside the client's own — is what this guards against.
    expect(connected).toEqual(oneMoreThan(before));
  }, 20000);

  it('installs no process listeners when hooks are disabled', async () => {
    const result = await signalHost({ hooks: 'false' });
    const before = hostCounts(result.stdout, 'before');
    const connected = hostCounts(result.stdout, 'connected');

    expect(connected).toEqual(before);
  }, 20000);

  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] satisfies NodeJS.Signals[])(
    'lets the host finish awaited cleanup on %s after the default hooks disconnected',
    async signal => {
      const result = await signalHost({ hooks: 'default', disconnectFirst: true, signal });

      // The last client released the shared listeners, so the host's own handler now runs to
      // completion instead of the process ending before `host: cleanup finished` (#29547).
      expect(result.stdout).toContain('host: starting cleanup');
      expect(result.stdout).toContain('host: cleanup finished');
      expect(result.code).toBe(0);
      expect(result.signal).toBeNull();

      expect(hostCounts(result.stdout, 'disconnected')).toEqual(hostCounts(result.stdout, 'before'));
    },
    20000,
  );
});

describe.skipIf(process.platform === 'win32')('MCPClient process hooks shared across clients', () => {
  it('shares one listener set across two default-hook clients and releases it on the last disconnect', async () => {
    const { code, stdout } = await runLifecycleHost('both');
    expect(code).toBe(0);

    const before = hostCounts(stdout, 'before');
    // One connected client installs the set; the second must not double it.
    expect(hostCounts(stdout, 'both-connected')).toEqual(oneMoreThan(before));
    // Disconnecting one of two clients keeps the set for the other, and a repeat is a no-op.
    expect(hostCounts(stdout, 'after-first-disconnect')).toEqual(oneMoreThan(before));
    expect(hostCounts(stdout, 'after-repeat-first-disconnect')).toEqual(oneMoreThan(before));
    // The last disconnect removes it, and a reconnect installs exactly one fresh set.
    expect(hostCounts(stdout, 'after-last-disconnect')).toEqual(before);
    expect(hostCounts(stdout, 'after-reconnect')).toEqual(oneMoreThan(before));
    expect(hostCounts(stdout, 'after-final-disconnect')).toEqual(before);
  }, 40000);

  it('lets a hooked client release the set even when an unhooked client stays connected', async () => {
    const { code, stdout } = await runLifecycleHost('mixed');
    expect(code).toBe(0);

    const before = hostCounts(stdout, 'before');
    // Only the first client is hooked, so it installs the set on its own.
    expect(hostCounts(stdout, 'both-connected')).toEqual(oneMoreThan(before));
    // Its disconnect removes the set even though the unhooked second client is still connected,
    // and the unhooked client's own disconnect changes nothing.
    expect(hostCounts(stdout, 'after-first-disconnect')).toEqual(before);
    expect(hostCounts(stdout, 'after-second-disconnect')).toEqual(before);
  }, 40000);
});

// --- Managed lifecycle (toMCPServerProxies) regression tests ---

/** Runs any managed-lifecycle fixture script, waits for READY, sends a signal. */
async function signalFixtureHost(script: string, signal: NodeJS.Signals = 'SIGTERM') {
  const host = spawn(process.execPath, ['--import', 'tsx', script, signal], {
    cwd: packageRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  host.stderr.on('data', chunk => {
    stderr += String(chunk);
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    host.once('error', reject);
    host.once('close', (code, signal) => resolve({ code, signal }));
  });
  const run = async () => {
    await new Promise<void>((resolve, reject) => {
      host.stdout.on('data', chunk => {
        stdout += String(chunk);
        if (stdout.includes('host: READY')) resolve();
      });
      void exited.then(() => reject(new Error(`Host exited before READY: ${stdout}\n${stderr}`)), reject);
    });
    host.kill(signal);
    return { ...(await exited), stdout, stderr };
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Managed host timed out: ${stdout}\n${stderr}`)), 20000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    host.kill('SIGKILL');
    await exited;
  }
}

describe.skipIf(process.platform === 'win32')('toMCPServerProxies() managed lifecycle', () => {
  it.each(['SIGTERM', 'SIGINT'] satisfies NodeJS.Signals[])(
    'lets the host finish cleanup on %s when lifecycle is delegated via toMCPServerProxies()',
    async signal => {
      const result = await signalFixtureHost(managedHostScript, signal);
      // The host's async cleanup must run to completion — the MCP process hooks
      // must not call process.exit(128+signal) and preempt it.
      expect(result.stdout).toContain('host: starting cleanup');
      expect(result.stdout).toContain('host: cleanup finished');
      expect(result.code).toBe(0);
      expect(result.signal).toBeNull();
    },
    25000,
  );

  it('installs no MCP process listeners when lifecycle is delegated', async () => {
    const result = await signalFixtureHost(managedHostScript, 'SIGTERM');
    const before = hostCounts(result.stdout, 'before');
    const connected = hostCounts(result.stdout, 'connected');
    // toMCPServerProxies() disables process hooks, so connecting MCP servers
    // must not add any listeners to the process.
    expect(connected).toEqual(before);
  }, 25000);

  it('releases hooks on already-connected clients when toMCPServerProxies() is called after listTools()', async () => {
    const result = await signalFixtureHost(connectFirstHostScript, 'SIGTERM');
    // The host connected before calling toMCPServerProxies(). The hooks installed
    // during connect must be released so the host's cleanup is not preempted.
    expect(result.stdout).toContain('host: starting cleanup');
    expect(result.stdout).toContain('host: cleanup finished');
    expect(result.code).toBe(0);
    expect(result.signal).toBeNull();

    // Hooks were installed on connect, then released by toMCPServerProxies().
    const before = hostCounts(result.stdout, 'before');
    const connected = hostCounts(result.stdout, 'connected');
    const afterProxies = hostCounts(result.stdout, 'after-proxies');
    expect(connected).toEqual(oneMoreThan(before));
    expect(afterProxies).toEqual(before);
  }, 25000);

  it('lets the host finish cleanup via real Mastra.shutdown() on SIGTERM', async () => {
    const result = await signalFixtureHost(mastraShutdownHostScript, 'SIGTERM');
    // Mastra.shutdown() closes registered MCP servers (proxies), which
    // disconnects the underlying transports. The host must exit cleanly.
    expect(result.stdout).toContain('host: starting cleanup');
    expect(result.stdout).toContain('host: cleanup finished');
    expect(result.code).toBe(0);
    expect(result.signal).toBeNull();
    // Verify connections were live before shutdown and torn down after.
    expect(result.stdout).toContain('host: stderr-before live,live');
    expect(result.stdout).toContain('host: stderr-after null,null');
  }, 25000);
});
