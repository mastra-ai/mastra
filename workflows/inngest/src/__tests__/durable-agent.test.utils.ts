/**
 * Test utilities for InngestAgent tests
 *
 * All tests share the same Inngest infrastructure. The workflow reconstructs
 * tools/model from Mastra at runtime by looking up the agent via agentId,
 * so test isolation is achieved through unique agent IDs and run IDs
 * rather than separate Inngest apps.
 */
import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { serve } from '@hono/node-server';
import type { ServerType } from '@hono/node-server';
import { CachingPubSub } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import type { ApiRoute } from '@mastra/core/server';
import { createHonoServer } from '@mastra/deployer/server';
import { DefaultStorage } from '@mastra/libsql';
import { Inngest } from 'inngest';

import { serve as inngestServe } from '../index';
import type { InngestFlowControlConfig } from '../types';
import type { InngestWorkflow } from '../workflow';
import { ensureInngestCliBinary } from './inngest-cli';

// Set INNGEST_TEST_PORT_OFFSET to run several dev servers side by side (one per test worker).
const PORT_OFFSET = Number(process.env.INNGEST_TEST_PORT_OFFSET ?? 0);
export const INNGEST_PORT = 4100 + PORT_OFFSET;
export const HANDLER_PORT = 4101 + PORT_OFFSET;
// The dev server's connect gateway ports clash between instances, so move them with the offset.
const CONNECT_PORT_ARGS = PORT_OFFSET
  ? [
      `--connect-gateway-port=${18289 + PORT_OFFSET}`,
      `--connect-gateway-grpc-port=${50052 + PORT_OFFSET * 3}`,
      `--connect-executor-grpc-port=${50053 + PORT_OFFSET * 3}`,
    ]
  : [];

// =============================================================================
// Shared Test Infrastructure
// =============================================================================

/** Shared state for all tests - initialized once in beforeAll */
let sharedInngest: Inngest | null = null;
let sharedMastra: Mastra | null = null;
let sharedServer: ServerType | null = null;
let inngestDevServer: ChildProcess | null = null;

type ApiRouteCreateHandler = Extract<ApiRoute, { createHandler: unknown }>['createHandler'];
type ApiRouteHandler = Awaited<ReturnType<ApiRouteCreateHandler>>;

/**
 * Generate unique test ID to isolate each test.
 * Uses a short UUID for readability in logs.
 */
export function generateTestId(): string {
  return crypto.randomUUID().slice(0, 8);
}

/**
 * Get the shared Inngest client.
 * All tests use the same Inngest client since workflow state is isolated by runId/agentId.
 */
export function getSharedInngest(): Inngest {
  if (!sharedInngest) {
    sharedInngest = new Inngest({
      id: 'durable-agent-tests',
      baseUrl: `http://localhost:${INNGEST_PORT}`,
    });
  }
  return sharedInngest;
}

/**
 * Get the shared Mastra instance.
 * @throws Error if called before setupSharedTestInfrastructure()
 */
export function getSharedMastra(): Mastra {
  if (!sharedMastra) {
    throw new Error('Shared Mastra not initialized. Call setupSharedTestInfrastructure() first.');
  }
  return sharedMastra;
}

/**
 * Wait for Inngest to sync with the app.
 */
export async function waitForInngestSync(ms = 500): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Start the Inngest dev server using the inngest-cli binary.
 * Returns a promise that resolves when the server is ready.
 *
 * `sdkUrl` is the app serve URL the dev server polls for function sync. Pass `null` for tests whose
 * app connects outbound via `connect()` instead of being served over HTTP.
 */
async function startInngestDevServer({
  sdkUrl = `http://localhost:${HANDLER_PORT}/inngest/api`,
  fastRetries = false,
}: { sdkUrl?: string | null; fastRetries?: boolean } = {}): Promise<ChildProcess> {
  const inngestBinary = ensureInngestCliBinary();
  return new Promise((resolve, reject) => {
    const args = [
      'dev',
      '-p',
      String(INNGEST_PORT),
      ...(sdkUrl ? ['-u', sdkUrl] : []),
      '--poll-interval=1',
      '--no-discovery',
      ...(fastRetries ? ['--retry-interval=1'] : []),
      ...CONNECT_PORT_ARGS,
    ];

    const proc = spawn(inngestBinary, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
    });
    // Don't leave the dev server behind if the test worker exits without tearing down.
    process.once('exit', () => proc.kill('SIGKILL'));

    let started = false;
    const timeout = setTimeout(() => {
      if (!started) {
        proc.kill();
        reject(new Error('Inngest dev server failed to start within 30s'));
      }
    }, 30000);

    const checkOutput = (output: string) => {
      // Inngest dev server outputs JSON logs - look for the API server starting
      // Example: {"time":"...","level":"INFO","msg":"starting server","caller":"api","addr":"0.0.0.0:4100"}
      if (output.includes('"starting server"') && output.includes(`"addr":"0.0.0.0:${INNGEST_PORT}"`)) {
        if (!started) {
          started = true;
          clearTimeout(timeout);
          resolve(proc);
        }
      }
    };

    proc.stdout?.on('data', (data: Buffer) => {
      checkOutput(data.toString());
    });

    proc.stderr?.on('data', (data: Buffer) => {
      // JSON output often goes to stderr
      checkOutput(data.toString());
    });

    proc.on('error', err => {
      clearTimeout(timeout);
      reject(err);
    });

    proc.on('exit', code => {
      if (!started) {
        clearTimeout(timeout);
        reject(new Error(`Inngest dev server exited with code ${code}`));
      }
    });
  });
}

/**
 * Wait for Inngest dev server to be reachable.
 */
async function waitForInngestReady(maxAttempts = 30, intervalMs = 1000): Promise<void> {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const response = await fetch(`http://localhost:${INNGEST_PORT}/health`);
      if (response.ok) {
        return;
      }
    } catch {
      // Server not ready yet
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Inngest dev server not ready after ${maxAttempts} attempts`);
}

/** Stop a dev server process, escalating to SIGKILL if it ignores SIGTERM. */
export async function stopInngestDevServer(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  // Wait for the exit, so a server started next on the same ports can bind them.
  const exited = new Promise<boolean>(resolve => proc.once('exit', () => resolve(true)));
  proc.kill('SIGTERM');
  const timedOut = new Promise<boolean>(resolve => setTimeout(() => resolve(false), 5_000).unref());
  if (!(await Promise.race([exited, timedOut]))) {
    proc.kill('SIGKILL');
    await exited;
  }
}

/**
 * Start an Inngest dev server for tests that don't serve their app over HTTP — e.g. tests that run
 * the app on a `connect()` worker, which dials the dev server's connect gateway outbound.
 *
 * Returns `null` when INNGEST_DEV_EXTERNAL=true, i.e. the caller runs against an existing server.
 * Pass the result to `stopInngestDevServer` in afterAll.
 */
export async function startConnectInngestDevServer(): Promise<ChildProcess | null> {
  if (process.env.INNGEST_DEV_EXTERNAL === 'true') return null;
  const proc = await startInngestDevServer({ sdkUrl: null });
  await waitForInngestReady();
  return proc;
}

/** Start a dev server that calls an app served over HTTP at `sdkUrl`. */
export async function startServeInngestDevServer(sdkUrl: string): Promise<ChildProcess> {
  const proc = await startInngestDevServer({ sdkUrl });
  await waitForInngestReady();
  return proc;
}

/**
 * Initialize shared test infrastructure.
 * Call this once in beforeAll for the test suite.
 *
 * This starts the Inngest dev server using npx (no Docker required).
 */
export async function setupSharedTestInfrastructure({
  observability,
  backgroundTasks,
  retries,
  fastRetries = false,
  workflows,
}: {
  workflows?: NonNullable<ConstructorParameters<typeof Mastra>[0]>['workflows'];
  observability?: NonNullable<ConstructorParameters<typeof Mastra>[0]>['observability'];
  backgroundTasks?: NonNullable<ConstructorParameters<typeof Mastra>[0]>['backgroundTasks'];
  retries?: InngestFlowControlConfig['retries'];
  fastRetries?: boolean;
} = {}): Promise<void> {
  // Start Inngest dev server first (needs to be running before we create the app server)
  // Skip if INNGEST_DEV_EXTERNAL=true (for running against Docker or existing server)
  if (process.env.INNGEST_DEV_EXTERNAL !== 'true') {
    try {
      inngestDevServer = await startInngestDevServer({ fastRetries });
      // Give it a moment to fully initialize
      await waitForInngestReady();
    } catch (error) {
      console.error('Failed to start Inngest dev server:', error);
      throw error;
    }
  }

  // Create shared Inngest client
  const inngest = getSharedInngest();

  // Create the shared workflow
  const { createInngestDurableAgenticWorkflow } = await import('../durable-agent/create-inngest-agentic-workflow');
  const workflow = createInngestDurableAgenticWorkflow({ inngest, retries });
  // Mastra serves the first workflow registered under this id, so this one
  // shadows each agent's own copy. Wire it the way `createInngestAgent` wires
  // that copy: agent stream events go through a CachingPubSub over the shared
  // server cache, so `observe()` and resume offsets can replay run history.
  // The chained `.commit()` builder loses the InngestWorkflow subtype, so cast back.
  (workflow as unknown as InngestWorkflow).__setPubsubFactory(
    defaultPubsub =>
      new CachingPubSub(defaultPubsub, getSharedMastra().serverCache, {
        shouldCache: topic => topic.startsWith('agent.stream.'),
      }),
  );

  // Create shared Mastra instance with the workflow pre-registered
  // This is required because Inngest reads workflows at serve() time
  sharedMastra = new Mastra({
    storage: new DefaultStorage({
      id: 'shared-test-storage',
      url: ':memory:',
    }),
    workflows: {
      [workflow.id]: workflow,
      ...workflows,
    },
    ...(observability ? { observability } : {}),
    ...(backgroundTasks ? { backgroundTasks } : {}),
    server: {
      apiRoutes: [
        {
          path: '/inngest/api',
          method: 'ALL',
          createHandler: async ({ mastra }) => inngestServe({ mastra, inngest }) as unknown as ApiRouteHandler,
        },
      ],
    },
  });

  // Scenarios that pass `backgroundTasks` (untilIdle wrapping, background tools)
  // register on this Mastra, so it needs the background task manager running.
  await sharedMastra.startWorkers();

  // Create and start shared server
  const app = await createHonoServer(sharedMastra);
  sharedServer = serve({
    fetch: app.fetch,
    port: HANDLER_PORT,
  });

  if (fastRetries) {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      await fetch(`http://localhost:${HANDLER_PORT}/inngest/api`, { method: 'PUT' });
      const registration = (await fetch(`http://localhost:${INNGEST_PORT}/dev`).then(response => response.json())) as {
        functions?: { slug: string }[];
      };
      if (registration.functions?.some((fn: { slug: string }) => fn.slug.endsWith(`workflow.${workflow.id}`))) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(`Inngest did not register ${workflow.id}`);
  }

  // Preserve the existing startup behavior for other suites.
  await waitForInngestSync(2000);
}

/** Simulate a dropped serve request without stopping its in-flight tool execution. */
export function dropSharedHandlerConnections(): void {
  if (!sharedServer || !('closeAllConnections' in sharedServer)) {
    throw new Error('Shared HTTP handler server is not initialized');
  }
  sharedServer.closeAllConnections();
}

/** Stop the owned scheduler and wait for its process and listening port to close. */
export async function stopSharedInngestDevServer(): Promise<void> {
  const server = inngestDevServer;
  if (!server) return;
  await stopInngestDevServer(server);
  const exited = () => server.exitCode !== null || server.signalCode !== null;
  if (!exited()) server.kill('SIGKILL');
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      await fetch(`http://localhost:${INNGEST_PORT}/health`, { signal: AbortSignal.timeout(1000) });
    } catch {
      if (exited()) {
        inngestDevServer = null;
        return;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Shared Inngest dev server did not exit and release its port');
}

/**
 * Teardown shared test infrastructure.
 * Call this once in afterAll for the test suite.
 */
export async function teardownSharedTestInfrastructure({ forceClose = false } = {}): Promise<void> {
  // Stop the app server first
  if (sharedServer) {
    const server = sharedServer;
    await new Promise<void>(resolve => {
      server.close(() => resolve());
      if (forceClose && 'closeAllConnections' in server) server.closeAllConnections();
    });
    sharedServer = null;
  }

  // Stop the Inngest dev server
  await stopInngestDevServer(inngestDevServer);
  inngestDevServer = null;

  await sharedMastra?.stopWorkers();
  sharedMastra = null;
  sharedInngest = null;
}

// =============================================================================
// Compatibility API
// =============================================================================

/**
 * Test setup result containing everything needed to run a test.
 */
export interface TestSetup {
  mastra: Mastra;
  cleanup: () => Promise<void>;
}
