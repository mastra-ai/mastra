import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { createApprovalRuntime } from '../../src/mastra/bootstrap.ts';
import { observeChild, signalProcessGroup, withinFixtureDeadline } from './child-process.ts';
import { fixtureCleanup } from './cleanup.ts';
import { startDevLauncher } from './dev-launcher.ts';
import { notificationProvider } from './notification-provider.ts';
import { PROPOSAL_FIXTURE_TIMEOUT_MS, proposalProvider } from './proposal-provider.ts';

export const TEMPLATE = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
export const SECRET = Buffer.alloc(32, 29).toString('base64url');
export const ORIGIN = 'https://approvals.example.test';
export function environment(): NodeJS.ProcessEnv {
  const { PATH, HOME, TMPDIR, LANG } = process.env;
  return {
    PATH,
    HOME,
    TMPDIR,
    LANG,
    DO_NOT_TRACK: '1',
    MASTRA_TELEMETRY_DISABLED: 'true',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
  };
}
export async function command(args: string[], env: NodeJS.ProcessEnv, cwd: string, timeoutMs?: number) {
  const child = spawn('npm', args, {
    cwd,
    env: { ...environment(), ...env },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', value => (output += value));
  child.stderr.setEncoding('utf8').on('data', value => (output += value));
  const { closed, checkError } = observeChild(child, 'npm command');
  const { code } = await withinFixtureDeadline(closed, 'npm command to close', timeoutMs).catch(async cause => {
    try {
      signalProcessGroup(child, 'SIGKILL');
      await withinFixtureDeadline(closed, 'terminated npm command to close');
    } catch (cleanupError) {
      throw new AggregateError([cause, cleanupError], `Could not terminate the stalled npm command\n${output}`);
    }
    throw new Error(`${cause.message}\n${output}`, { cause });
  });
  checkError();
  return { code, output };
}
export async function copyTemplateApp(app: string): Promise<void> {
  await cp(join(TEMPLATE, 'src'), join(app, 'src'), { recursive: true });
  for (const file of ['package.json', 'tsconfig.json']) await cp(join(TEMPLATE, file), join(app, file));
  await cp(join(TEMPLATE, 'scripts'), join(app, 'scripts'), { recursive: true });
  await symlink(join(TEMPLATE, 'node_modules'), join(app, 'node_modules'), 'dir');
}

/** Runs the shipped app with local service boundaries, a fixture clock and process exit tracking. */
export async function standalone(t: TestContext, { defaultDatabase = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'approval-operations-'));
  const cleanup = fixtureCleanup(t, 'Standalone approval fixture');
  cleanup(() => rm(root, { recursive: true, force: true }));
  const app = join(root, 'app');
  const provider = await notificationProvider();
  cleanup(provider.close);
  const proposals = await proposalProvider(cleanup);
  await copyTemplateApp(app);
  await writeFile(
    join(app, 'src/mastra/index.ts'),
    `
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { Mastra } from '@mastra/core/mastra';
import { Resend } from 'resend';
import { composeApprovalRuntime } from './bootstrap.ts';
import { ResendApprovalAdapter } from './approvals/resend.ts';
import { approvalRuntimeOptions, startDevRecoveryWorker } from './runtime.ts';
const lifetime = createConnection({ host: '127.0.0.1', port: Number(process.env.FIXTURE_LIFETIME_PORT) });
await once(lifetime, 'connect');
lifetime.unref();
const runtime = composeApprovalRuntime(() => mastra, {
  ...approvalRuntimeOptions(),
  now: () => Number(process.env.FIXTURE_NOW),
  intervalMs: Number(process.env.FIXTURE_INTERVAL ?? 1000),
  proposalProvider: { generate: async input => {
    const response = await fetch(process.env.FIXTURE_PROPOSALS!, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(${PROPOSAL_FIXTURE_TIMEOUT_MS}),
    });
    if (!response.ok) throw new Error('Synthetic proposal unavailable');
    return response.json();
  } },
  email: new ResendApprovalAdapter({ apiKey: 're_fixture', createClient: key => new Resend(key, { baseUrl: process.env.FIXTURE_EMAIL! }) }),
});
export const mastra = new Mastra({ ...runtime.configuration, server: runtime.server });
if (process.env.FIXTURE_INTERRUPT) {
  const checkpoints = runtime.getApprovals().checkpoints;
  const action = process.env.FIXTURE_INTERRUPT === 'cancel' ? 'cancel' : 'resume';
  const original = checkpoints[action].bind(checkpoints);
  checkpoints[action] = async (...args) => {
    const result = await original(...args);
    console.log('FIXTURE_NATIVE_ACTION_PERSISTED');
    await new Promise(() => {});
    return result;
  };
}
await startDevRecoveryWorker(mastra);
`,
  );
  const url = `file:${join(defaultDatabase ? app : root, 'mastra.db')}`;
  const storage = new LibSQLFactoryStorage({ id: 'mastra-storage', url });
  cleanup(() => storage.close());
  const reader = createApprovalRuntime({
    storage,
    logger: false,
    configuration: () => ({
      origin: ORIGIN,
      signingSecret: Buffer.from(SECRET, 'base64url'),
      sender: 'Approvals <approvals@example.test>',
    }),
    email: provider.adapter(),
    now: () => clock,
  });
  cleanup(() => reader.mastra.shutdown());
  let clock = Date.now();
  const env = {
    DATABASE_PROVIDER: 'local',
    ...(defaultDatabase ? {} : { MASTRA_STORAGE_URL: url }),
    APPROVAL_SIGNING_SECRET: SECRET,
    APPROVAL_BASE_URL: ORIGIN,
    RESEND_FROM: 'Approvals <approvals@example.test>',
    RESEND_API_KEY: 're_fixture',
    DEMO_APPROVER_EMAIL: 'reviewer@example.test',
    APPROVAL_MODE: 'confirmation',
    APPROVAL_LIFETIME_MINUTES: '1',
    FIXTURE_EMAIL: provider.baseUrl,
    FIXTURE_PROPOSALS: proposals.endpoint,
  };
  const start = async (settings: { interval?: number; interrupt?: 'resume' | 'cancel' } = {}) => {
    // The app owns this connection until exit, including when SIGKILL skips shutdown hooks.
    const lifetime = createServer(connection => {
      connection.on('error', () => {}); // A reset also ends the peer's connection.
    });
    lifetime.listen(0, '127.0.0.1');
    await once(lifetime, 'listening');
    const lifetimeAddress = lifetime.address();
    assert.ok(lifetimeAddress && typeof lifetimeAddress !== 'string');
    let listenerClosed: Promise<void> | undefined;
    const closeListener = () =>
      (listenerClosed ??= new Promise<void>((resolve, reject) =>
        lifetime.close(error => (error ? reject(error) : resolve())),
      ));
    cleanup(() => withinFixtureDeadline(closeListener(), 'application lifetime listener to close'));

    const launcher = await startDevLauncher(app, {
      ...environment(),
      ...env,
      FIXTURE_LIFETIME_PORT: String(lifetimeAddress.port),
      FIXTURE_NOW: String(clock),
      FIXTURE_INTERVAL: String(settings.interval ?? 1000),
      FIXTURE_INTERRUPT: settings.interrupt ?? '',
    });
    const stop = async (sig: NodeJS.Signals = 'SIGTERM') => {
      await Promise.all([
        launcher.stop(sig),
        withinFixtureDeadline(closeListener(), 'application lifetime listener to close'),
      ]);
    };
    cleanup(() => stop('SIGKILL'));
    return {
      base: launcher.base,
      get output() {
        return launcher.output;
      },
      stop,
    };
  };
  await reader.getApprovals().repository.initialize();
  return {
    app,
    root,
    env,
    reader,
    approvals: reader.getApprovals(),
    provider,
    proposals,
    start,
    setTime: (value: number) => {
      clock = value;
    },
  };
}
