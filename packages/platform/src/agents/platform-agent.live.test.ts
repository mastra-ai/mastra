import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { MastraPlatform } from '../mastra-platform';
import type { PlatformAgent } from './platform-agent';

// Runs PlatformAgent's thread methods against a real Platform (e.g. the dev monolith) with a real model.
// PLATFORM_AGENT_LIVE=1 MASTRA_PLATFORM_API_URL=... MASTRA_PLATFORM_ACCESS_TOKEN=... MASTRA_PROJECT_ID=... PLATFORM_AGENT_ID=... pnpm vitest run src/agents/platform-agent.live.test.ts
const live = !!process.env.PLATFORM_AGENT_LIVE;
const TIMEOUT = 120_000;

const project = () =>
  new MastraPlatform({
    apiUrl: process.env.MASTRA_PLATFORM_API_URL,
    accessToken: process.env.MASTRA_PLATFORM_ACCESS_TOKEN,
  }).getProject(process.env.MASTRA_PROJECT_ID!);

async function readUntil(stream: ReadableStream<any>, done: (chunk: any) => boolean, timeoutMs = 90_000) {
  const reader = stream.getReader();
  const seen: any[] = [];
  const timer = setTimeout(() => reader.cancel(new Error('timed out')).catch(() => {}), timeoutMs);
  try {
    while (true) {
      const { value, done: ended } = await reader.read();
      if (ended) throw new Error(`Stream ended early; saw ${seen.map(c => c.type).join(', ')}`);
      seen.push(value);
      if (done(value)) return seen;
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

const runEnded = (chunk: any) =>
  chunk.type === 'finish' ||
  chunk.type === 'abort' ||
  (chunk.type === 'thread-run-status' && chunk.payload?.status !== 'running');
const textOf = (seen: any[], runId?: string) =>
  seen
    .filter(c => c.type === 'text-delta' && (!runId || c.runId === runId))
    .map(c => c.payload.text)
    .join('');

describe.skipIf(!live)('PlatformAgent thread runtime on a real Platform', () => {
  const agentId = process.env.PLATFORM_AGENT_ID!;
  const target = () => ({ resourceId: `live-user-${randomUUID()}`, threadId: `live-thread-${randomUUID()}` });
  const client = (): Promise<PlatformAgent> => project().getAgent(agentId);

  it(
    'shows two subscribers a run a third client starts',
    async () => {
      const [a, b, sender] = await Promise.all([client(), client(), client()]);
      const t = target();
      const subA = await a.subscribeToThread(t);
      const subB = await b.subscribeToThread(t);
      const { runId } = await sender.sendMessage('Say hello.', t).accepted;
      const [seenA, seenB] = await Promise.all([
        readUntil(subA.stream, c => runEnded(c) && c.runId === runId),
        readUntil(subB.stream, c => runEnded(c) && c.runId === runId),
      ]);
      expect(textOf(seenA, runId).length).toBeGreaterThan(0);
      expect(textOf(seenB, runId)).toBe(textOf(seenA, runId));
      subA.unsubscribe();
      subB.unsubscribe();
    },
    TIMEOUT,
  );

  it(
    'replays history to a subscriber that reconnects',
    async () => {
      const agent = await client();
      const t = target();
      const first = await agent.subscribeToThread(t);
      const { runId } = await agent.sendMessage('Name a color.', t).accepted;
      const seen = await readUntil(first.stream, c => runEnded(c) && c.runId === runId);
      first.unsubscribe();

      const again = await (await client()).subscribeToThread({ ...t, withInitialHistory: true });
      const [history] = await readUntil(again.stream, c => c.type === 'thread-history');
      expect(JSON.stringify(history)).toContain('Name a color.');
      expect(JSON.stringify(history)).toContain(textOf(seen, runId).trim().slice(0, 10));
      again.unsubscribe();
    },
    TIMEOUT,
  );

  it(
    'runs a queued message after the active run',
    async () => {
      const agent = await client();
      const t = target();
      const sub = await agent.subscribeToThread(t);
      const first = await agent.sendMessage('Count from 1 to 20.', t).accepted;
      const second = await agent.queueMessage('Now say done.', t).accepted;
      const seen = await readUntil(sub.stream, c => runEnded(c) && c.runId === second.runId);
      const order = [...new Set(seen.filter(c => c.type === 'text-delta').map(c => c.runId))];
      expect(order).toEqual([first.runId, second.runId]);
      sub.unsubscribe();
    },
    TIMEOUT,
  );

  it(
    "lets another client abort the thread's active run",
    async () => {
      const [agent, other] = await Promise.all([client(), client()]);
      const t = target();
      const sub = await agent.subscribeToThread(t);
      const { runId } = await agent.sendMessage('Write a 500 word essay about rivers.', t).accepted;
      await readUntil(sub.stream, c => c.type === 'text-delta' && c.runId === runId);
      expect(other.abortThreadStream(t)).toBe(true);
      await readUntil(sub.stream, c => runEnded(c) && c.runId === runId);
      expect(sub.activeRunId()).toBeNull();
      sub.unsubscribe();
    },
    TIMEOUT,
  );

  it(
    'gives a subscriber that reconnects mid-run the rest of that run',
    async () => {
      const agent = await client();
      const t = target();
      const first = await agent.subscribeToThread(t);
      const { runId } = await agent.sendMessage('Write a 300 word essay about rivers.', t).accepted;
      await readUntil(first.stream, c => c.type === 'text-delta' && c.runId === runId);
      first.unsubscribe();

      const again = await (await client()).subscribeToThread(t);
      const seen = await readUntil(again.stream, c => runEnded(c) && c.runId === runId);
      expect(textOf(seen, runId).length).toBeGreaterThan(0);
      again.unsubscribe();
    },
    TIMEOUT,
  );

  const pauseForApproval = async (agent: PlatformAgent, t: { resourceId: string; threadId: string }) => {
    const sub = await (await client()).subscribeToThread(t);
    const { runId } = await agent.sendMessage('Call the list_agents tool, then tell me how many agents there are.', {
      ...t,
      ifIdle: { streamOptions: { requireToolApproval: true } },
    }).accepted;
    const approval = (await readUntil(sub.stream, c => c.type === 'tool-call-approval' && c.runId === runId)).at(-1);
    expect(approval.payload.toolName).toBe('list_agents');
    return { sub, runId, toolCallId: approval.payload.toolCallId as string };
  };

  it(
    'pauses a run for tool approval and finishes it once another client approves',
    async () => {
      const [agent, approver] = await Promise.all([client(), client()]);
      const t = target();
      const { sub, runId, toolCallId } = await pauseForApproval(agent, t);
      expect((await approver.listSuspendedRuns(t)).runs.map(run => run.runId)).toContain(runId);

      const resumed = await approver.approveToolCall({ runId, toolCallId, ...t });
      await resumed.consumeStream();
      expect((await resumed.toolResults).map(r => r.payload.toolName)).toEqual(['list_agents']);
      expect((await resumed.text).length).toBeGreaterThan(0);
      const seen = await readUntil(sub.stream, c => c.type === 'tool-result' && c.runId === runId);
      expect(seen.at(-1).payload.toolName).toBe('list_agents');
      sub.unsubscribe();
    },
    TIMEOUT,
  );

  it(
    'declines a paused tool call without running the tool',
    async () => {
      const agent = await client();
      const t = target();
      const { sub, runId, toolCallId } = await pauseForApproval(agent, t);
      const resumed = await agent.declineToolCall({ runId, toolCallId, ...t });
      await resumed.consumeStream();
      expect(
        (await resumed.toolResults).filter(
          r => r.payload.toolName === 'list_agents' && Array.isArray(r.payload.result),
        ),
      ).toEqual([]);
      // A real model may ask for the tool again after a decline; the declined call itself must be gone.
      const pending = (await agent.listSuspendedRuns(t)).runs.flatMap(run => run.toolCalls ?? []);
      expect(pending.map(call => call.toolCallId)).not.toContain(toolCallId);
      sub.unsubscribe();
    },
    TIMEOUT,
  );

  it(
    'round-trips an objective across clients',
    async () => {
      const [agent, other] = await Promise.all([client(), client()]);
      const t = target();
      await agent.generate('Hi.', { memory: { thread: t.threadId, resource: t.resourceId } });
      expect((await agent.setObjective('Find the May invoice', t))?.objective).toBe('Find the May invoice');
      expect((await other.getObjective(t))?.objective).toBe('Find the May invoice');
      await other.clearObjective(t);
      expect(await agent.getObjective(t)).toBeUndefined();
    },
    TIMEOUT,
  );
});
