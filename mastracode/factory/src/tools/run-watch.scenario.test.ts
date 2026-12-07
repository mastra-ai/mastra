/**
 * Scenario: a side session's failed run reaches the session that started it.
 *
 * Drives a real `AgentController` session through the observer the Factory attaches
 * to every session and the real run-end backstop. Only the model and the delivery
 * are fakes: the model decides how each run ends, the delivery records what the
 * origin would hear.
 */
import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { InMemoryNotificationsStorage } from '@mastra/core/notifications';
import { InMemoryStore } from '@mastra/core/storage';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { Workspace } from '@mastra/core/workspace';
import { describe, expect, it, vi } from 'vitest';

import { reportNotification, sendRunEndReport } from './reports.js';
import type { FactoryReporting } from './reports.js';
import { observeSessionRunReports } from './run-watch.js';
import type { EndedRun } from './run-watch.js';

vi.setConfig({ testTimeout: 30_000 });

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const ORIGIN = { sessionId: 'origin', threadId: 'thread-origin' };
type Chunk = Record<string, unknown>;

const answer: Chunk[] = [
  { type: 'stream-start', warnings: [] },
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: 'Pushed the fix.' },
  { type: 'text-end', id: 't' },
  { type: 'finish', finishReason: 'stop', usage },
];

// What the provider throws when it can't be reached, as production logged it.
const connectTimeout = () =>
  Object.assign(new Error('Cannot connect to API: Connect Timeout Error'), {
    name: 'AI_APICallError',
    isRetryable: true,
    cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
  });

/** Each model call: chunks to stream (now or later), an error to throw, or `hang` until the run is stopped. */
type Response = Chunk[] | Promise<Chunk[]> | Error | 'hang';

async function mount(respond: (call: number) => Response) {
  let calls = 0;
  const model = new MastraLanguageModelV2Mock({
    doStream: async ({ abortSignal }) => {
      const response = await respond(calls++);
      if (response instanceof Error) throw response;
      if (response === 'hang') {
        await new Promise((_, reject) =>
          abortSignal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
        );
      }
      const chunks = response as Chunk[];
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
          },
        }),
      };
    },
  });
  const storage = new InMemoryStore();
  const agent = new Agent({
    id: 'factory-agent',
    name: 'factory agent',
    instructions: 'You work on a side session.',
    model,
    memory: new MockMemory({ storage }),
  });
  const mastra = new Mastra({ agents: { 'factory-agent': agent }, logger: false, storage });
  const controller = new AgentController({
    workspace: new Workspace({ name: 'test-workspace', skills: ['/tmp/test-skills'] }),
    id: 'code',
    storage,
    modes: [{ id: 'build', name: 'Build', default: true, agent: mastra.getAgent('factory-agent') }],
  });
  await controller.init();
  const session = await controller.createSession({ id: 'side-1', resourceId: 'project-1', ownerId: 'user-1' });
  await session.thread.create();
  const sender = { sessionId: 'side-1', threadId: session.thread.getId()!, userId: 'user-1' };

  const notifications = new InMemoryNotificationsStorage();
  const heard: string[] = [];
  const reporting: FactoryReporting = {
    notifications,
    deliver: async (target, notification) => {
      heard.push(notification.summary);
      const record = await notifications.createNotification({
        ...notification,
        source: 'factory-session',
        threadId: target.threadId,
        resourceId: target.sessionId,
      });
      return { delivered: 'woken', notificationId: record.id };
    },
  };
  const ends: string[] = [];
  const endedRuns: EndedRun[] = [];
  session.subscribe(event => {
    if (event.type === 'agent_end') ends.push(event.reason);
  });
  observeSessionRunReports(session, async (outcome, run) => {
    endedRuns.push(run);
    await sendRunEndReport(reporting, {
      sender,
      recipients: [ORIGIN],
      runId: run.id,
      outcome,
      subject: 'The side session "vault grants"',
    });
  });
  /** The agent's own `done` report to its origin, as factory_message_origin sends it. */
  const reportDone = () => {
    const report = reportNotification({ sender, status: 'done', message: 'PR #5023 is updated.' });
    const run = session.run.getRunId();
    if (!run) throw new Error('reported outside a run');
    return notifications.createNotification({
      ...report,
      attributes: { ...report.attributes, run },
      source: 'factory-session',
      threadId: ORIGIN.threadId,
      resourceId: ORIGIN.sessionId,
    });
  };
  const runEnded = (count: number) => vi.waitFor(() => expect(ends).toHaveLength(count), { timeout: 20_000 });
  return { session, heard, ends, endedRuns, reportDone, runEnded };
}

const failure =
  'The side session "vault grants" failed: the run ended in error: Cannot connect to API: Connect Timeout Error';

describe('a side session run that fails', () => {
  it('reaches its origin after an earlier run reported done and finished', async () => {
    let env!: Awaited<ReturnType<typeof mount>>;
    env = await mount(call => {
      if (call > 0) return connectTimeout();
      void env.reportDone();
      return answer;
    });

    await env.session.sendMessage({ content: 'address the review' });
    await env.runEnded(1);
    await env.session.sendMessage({ content: 'Ryan requested changes' }).catch(() => undefined);
    await env.runEnded(2);

    expect(env.ends).toEqual(['complete', 'error']);
    await vi.waitFor(() => expect(env.heard).toEqual([failure]));
  });

  it('reaches its origin after an earlier run reported done and was then stopped', async () => {
    let env!: Awaited<ReturnType<typeof mount>>;
    env = await mount(call => {
      if (call > 0) return connectTimeout();
      void env.reportDone().then(() => setTimeout(() => env.session.abort(), 10));
      return 'hang';
    });

    await env.session.sendMessage({ content: 'address the review' }).catch(() => undefined);
    await env.runEnded(1);
    await env.session.sendMessage({ content: 'Ryan requested changes' }).catch(() => undefined);
    await env.runEnded(2);

    expect(env.ends).toEqual(['aborted', 'error']);
    await vi.waitFor(() => expect(env.heard).toEqual([failure]));
  });
});

describe('each run end of a session', () => {
  it('names the run, when it started, and the signals that reached it, whatever ran before', async () => {
    let releaseWake!: () => void;
    const env = await mount(call => {
      if (call === 1) {
        // The wake's model call waits, so the second kickoff arrives while it runs.
        return new Promise<void>(resolve => (releaseWake = resolve)).then(() => answer);
      }
      return answer;
    });
    const signal = (id: string, kind: 'kickoff' | 'wake') =>
      env.session.sendSignal(
        kind === 'kickoff'
          ? { id, type: 'reactive', tagName: 'skill', attributes: { name: 'factory-review' }, contents: 'Review it.' }
          : { id, type: 'notification', tagName: 'notification-summary', contents: 'github: 2' },
        { requireDelivery: true },
      ).accepted;

    expect((await signal('kick-1', 'kickoff')).action).toBe('wake');
    await env.runEnded(1);
    expect((await signal('wake-1', 'wake')).action).toBe('wake');
    await vi.waitFor(() => expect(releaseWake).toBeDefined());
    expect((await signal('kick-2', 'kickoff')).action).toBe('deliver');
    releaseWake();
    await env.runEnded(2);
    await env.session.sendMessage({ content: 'Anything else?' });
    await env.runEnded(3);

    // Each end reads the run's stored signals before reporting.
    await vi.waitFor(() => expect(env.endedRuns).toHaveLength(3));
    const [first, second, third] = env.endedRuns;
    expect(
      env.endedRuns.map(run => run.signalIds?.filter(id => id.startsWith('kick-') || id.startsWith('wake-'))),
    ).toEqual([['kick-1'], ['wake-1', 'kick-2'], []]);
    expect(new Set(env.endedRuns.map(run => run.id)).size).toBe(3);
    expect(first!.startedAt <= second!.startedAt && second!.startedAt <= third!.startedAt).toBe(true);
  });
});
