import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { LLMock } from '@copilotkit/aimock';
import { createMastraCode } from '@mastra/code-sdk';
import {
  resolveAuthenticatedCredentialTenant,
  setCredentialStoreProvider,
} from '@mastra/code-sdk/agents/credential-resolver';
import { EventEmitterPubSub } from '@mastra/core/events';
import { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { LibSQLStore } from '@mastra/libsql';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { resetTenantCredentialResolverForTests } from '../routes/tenant-credentials.js';
import { acquireCheckoutHold, FactoryCheckoutHoldProcessor, holdToolCallForCheckout } from './checkout-hold.js';

vi.setConfig({ testTimeout: 60_000 });

const OWNER = 'user-owner';
const ORG = 'org-1';
const MODEL = 'gpt-5.4-mini';

let directory: string;
let mock: LLMock;
let stops: Array<() => Promise<void> | void>;
/** Model-written, so unique to each run as it is on a real server. */
let TOOL_CALL_ID: string;
/** Tool calls that have reached the pre-tool gate, whether or not it has let them through. */
let callsAtGate: number;
/** Tool calls the gate has finished with: let through, or refused. */
let callsPastGate: number;

beforeEach(async () => {
  directory = mkdtempSync(path.join(tmpdir(), 'factory-checkout-hold-'));
  mock = new LLMock({ port: 0 });
  await mock.start();
  vi.stubEnv('OPENAI_BASE_URL', `${mock.url.replace(/\/+$/, '')}/v1`);
  vi.stubEnv('OPENAI_API_KEY', 'process-env-key-must-not-be-used');
  vi.stubEnv('MASTRA_APP_DATA_DIR', path.join(directory, 'app-data'));
  vi.stubEnv('MASTRACODE_DISABLE_UNIX_SOCKET_PUBSUB', '1');
  vi.stubEnv('MASTRACODE_DISABLE_OBSERVATIONAL_MEMORY', '1');
  stops = [];
  callsAtGate = 0;
  callsPastGate = 0;
  TOOL_CALL_ID = `call_${randomUUID().replaceAll('-', '')}`;
  setCredentialStoreProvider(
    () => ({
      allowEnvironmentFallback: false,
      reload: () => {},
      get: () => ({ type: 'api_key', key: 'key' }),
      getStoredApiKey: () => 'key',
      getApiKey: async () => 'key',
    }),
    async requestContext => resolveAuthenticatedCredentialTenant(requestContext),
  );
});

afterEach(async () => {
  resetTenantCredentialResolverForTests();
  for (const stop of stops.splice(0).reverse()) await stop();
  await mock.stop();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

// A Factory session's agent asked to commit, and the commit waits for a person.
// Meanwhile someone rebases the session's merge request, which rewrites the
// checkout the commit would land on. Everything here is the real runtime: the
// session, its run, the approval and the tool; only the model is scripted.
describe('scenario: a tool call approved while the session checkout is being rebased', () => {
  const ownerContext = () => new RequestContext([['user', { workosId: OWNER, organizationId: ORG }]]);

  /** A Factory server over the session's storage, wired with the checkout hold as `factory.ts` wires it. */
  async function factoryServer(committedOn: string[], checkout: { head: string }) {
    const settingsPath = path.join(directory, 'settings.json');
    writeFileSync(
      settingsPath,
      JSON.stringify({
        onboarding: { skippedAt: '2026-01-01T00:00:00.000Z', version: 1 },
        models: { activeModelPackId: null, modeDefaults: { build: `openai/${MODEL}`, plan: `openai/${MODEL}` } },
      }),
    );
    const code = await createMastraCode({
      cwd: directory,
      homeDir: directory,
      configDir: '.mastracode-test',
      settingsPath,
      storage: new LibSQLStore({ id: 'checkout-hold', url: `file:${path.join(directory, 'mastra.db')}` }),
      storageBackend: 'libsql',
      pubsub: new EventEmitterPubSub(),
      disableMcp: true,
      disableHooks: true,
      disableEnvFile: true,
      disablePlugins: true,
      disableGithubSignals: true,
      createInitialThread: false,
      // The session asks a person before the tool runs, as a gated Factory tool does.
      initialState: { yolo: false },
      inputProcessors: [new FactoryCheckoutHoldProcessor()],
      // Factory passes `holdToolCallForCheckout` itself; the count only lets a test see a call arrive.
      preToolGate: async toolCall => {
        callsAtGate += 1;
        try {
          await holdToolCallForCheckout(toolCall);
        } finally {
          callsPastGate += 1;
        }
      },
      extraTools: {
        commit_work: createTool({
          id: 'commit_work',
          description: 'Commit the work in the session checkout. A person approves each commit.',
          inputSchema: z.object({ message: z.string() }),
          requireApproval: true,
          // Records the head the commit landed on.
          execute: async () => {
            committedOn.push(checkout.head);
            return { committedOn: checkout.head };
          },
        }),
      },
    });
    const sessions: Array<{ thread: { detachFromCurrent(): void } }> = [];
    let stopped = false;
    /** What a server going away does: its sessions let go of their threads, leaving suspended runs stored. */
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      for (const session of sessions) session.thread.detachFromCurrent();
      await code.controller.destroy();
      await code.controller.getMastra()!.shutdown();
    };
    stops.push(stop);
    const openSession = async (sessionId: string) => {
      const session = await code.controller.createSession({
        id: sessionId,
        resourceId: sessionId,
        threadId: sessionId,
        ownerId: OWNER,
        requestContext: ownerContext(),
      });
      sessions.push(session);
      return session;
    };
    return { openSession, stop };
  }

  async function sessionWaitingForApproval(sessionId: string, committedOn: string[], checkout: { head: string }) {
    mock.on(
      { sequenceIndex: 0 },
      { toolCalls: [{ id: TOOL_CALL_ID, name: 'commit_work', arguments: JSON.stringify({ message: 'Follow up' }) }] },
    );
    mock.onMessage(/.*/, { content: 'Committed.' });
    const server = await factoryServer(committedOn, checkout);
    const session = await server.openSession(sessionId);
    const errors: string[] = [];
    session.subscribe(event => {
      if (event.type === 'error') errors.push(event.error.message);
    });
    const run = session
      .sendMessage({ content: 'Commit the follow-up.', requestContext: ownerContext() })
      .catch(() => {});
    await vi.waitFor(
      () => {
        expect(errors).toEqual([]);
        expect(session.approval.list().map(gate => gate.toolCallId)).toEqual([TOOL_CALL_ID]);
      },
      { timeout: 30_000 },
    );
    return { ...server, session, errors, run };
  }

  /** The rebase route's part: take the checkout, move it to the rebased head, give it back. */
  function rebaseInProgress(sessionId: string, checkout: { head: string }) {
    const release = acquireCheckoutHold(sessionId);
    if (!release) throw new Error('The checkout is already held.');
    return {
      finish: () => {
        checkout.head = 'rebased';
        release();
      },
    };
  }

  /**
   * The run carries on to its reply and ends. A server shut down mid-run leaves run state behind
   * in this process, and the next test's session would then not stop for its approval.
   */
  async function runFinished(session: { run: { isRunning(): boolean } }, requestsBefore: number) {
    await vi.waitFor(
      () => {
        expect(mock.getRequests().length).toBeGreaterThan(requestsBefore);
        expect(session.run.isRunning()).toBe(false);
      },
      { timeout: 30_000 },
    );
  }

  // Technical: approving a call resumes the run at the tool, with no model step in between, so
  // the hold in `processInputStep` never sees it. The pre-tool gate holds the tool itself.
  it('runs the approved tool only after the checkout has followed the rebase', async () => {
    const sessionId = randomUUID();
    const checkout = { head: 'before-rebase' };
    const committedOn: string[] = [];
    const { session, errors } = await sessionWaitingForApproval(sessionId, committedOn, checkout);
    const rebase = rebaseInProgress(sessionId, checkout);
    const requestsBefore = mock.getRequests().length;

    const answered = session.respondToToolApproval({
      decision: 'approve',
      toolCallId: TOOL_CALL_ID,
      requestContext: ownerContext(),
    });
    expect(answered).toMatchObject({ accepted: true });
    // The call has reached the tool and is held there.
    await vi.waitFor(() => expect(callsAtGate).toBe(1), { timeout: 30_000 });
    expect(committedOn).toEqual([]);

    rebase.finish();

    await vi.waitFor(() => expect(committedOn).toEqual(['rebased']), { timeout: 30_000 });
    await runFinished(session, requestsBefore);
    expect(errors).toEqual([]);
  });

  // Technical: the held call must end with the run. Left waiting, it would run the tool when the
  // hold is given back, after the person stopped the run.
  it('never runs an approved tool whose run was stopped while it waited for the rebase', async () => {
    const sessionId = randomUUID();
    const checkout = { head: 'before-rebase' };
    const committedOn: string[] = [];
    const { session } = await sessionWaitingForApproval(sessionId, committedOn, checkout);
    const rebase = rebaseInProgress(sessionId, checkout);
    session.respondToToolApproval({ decision: 'approve', toolCallId: TOOL_CALL_ID, requestContext: ownerContext() });
    await vi.waitFor(() => expect(callsAtGate).toBe(1), { timeout: 30_000 });

    await session.abort();
    rebase.finish();

    // The gate is done with the call; a tool it let through would run in the next turn of the loop.
    await vi.waitFor(() => expect(callsPastGate).toBe(1), { timeout: 30_000 });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(committedOn).toEqual([]);
    expect(session.run.isRunning()).toBe(false);
  });

  it('runs an approved tool at once when no rebase is in progress', async () => {
    const sessionId = randomUUID();
    const checkout = { head: 'before-rebase' };
    const committedOn: string[] = [];
    const { session, errors } = await sessionWaitingForApproval(sessionId, committedOn, checkout);
    const requestsBefore = mock.getRequests().length;

    session.respondToToolApproval({ decision: 'approve', toolCallId: TOOL_CALL_ID, requestContext: ownerContext() });

    await vi.waitFor(() => expect(committedOn).toEqual(['before-rebase']), { timeout: 30_000 });
    await runFinished(session, requestsBefore);
    expect(errors).toEqual([]);
  });

  // Technical: after a restart nothing is parked in memory; the approval resumes the stored
  // suspended run by its id, again straight into the tool.
  it('holds a stored tool call approved after the server restarted', async () => {
    const sessionId = randomUUID();
    const checkout = { head: 'before-rebase' };
    const committedOn: string[] = [];
    const first = await sessionWaitingForApproval(sessionId, committedOn, checkout);
    await first.stop();
    await first.run;
    expect(first.session.run.isRunning()).toBe(false);
    expect(committedOn).toEqual([]);

    const { openSession } = await factoryServer(committedOn, checkout);
    const session = await openSession(sessionId);
    expect(session.approval.list()).toEqual([]);
    await expect(session.hasPersistedToolApproval(TOOL_CALL_ID)).resolves.toBe(true);
    const rebase = rebaseInProgress(sessionId, checkout);

    const resumed = session.respondToPersistedToolApproval({
      toolCallId: TOOL_CALL_ID,
      approved: true,
      requestContext: ownerContext(),
    });
    await vi.waitFor(() => expect(callsAtGate).toBe(1), { timeout: 30_000 });
    expect(committedOn).toEqual([]);

    rebase.finish();

    await resumed;
    await vi.waitFor(() => expect(committedOn).toEqual(['rebased']), { timeout: 30_000 });
  });
});
