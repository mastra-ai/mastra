import { appendFileSync } from 'node:fs';
import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { Mastra } from '@mastra/core/mastra';
import { createTool } from '@mastra/core/tools';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { z } from 'zod';
import { RedisStreamsPubSub } from '../src/index.ts';

// One app, two deploys sharing storage and Redis: `owner` runs the evented engine and parks a tool approval;
// `replacement` is the next deploy, rolled back to the plain engine or, with REPLACEMENT_ENGINE=evented, on the
// same engine. It reopens the session, answers the approval it replays, and then sends a fresh message.
const role = process.env.ROLE;
const ids = { id: 'rollback-session', ownerId: 'owner', resourceId: 'rollback-user', threadId: 'rollback-thread' };

const lookup = createTool({
  id: 'lookup',
  description: 'Looks something up',
  inputSchema: z.object({}),
  requireApproval: true,
  execute: async () => {
    appendFileSync(process.env.LEDGER!, `${role}\n`);
    return { found: true };
  },
});

const stream = (chunks: unknown[]) =>
  new ReadableStream({
    start(controller) {
      for (const chunk of [{ type: 'stream-start', warnings: [] }, ...chunks]) controller.enqueue(chunk);
      controller.close();
    },
  });
const finish = (finishReason: string) => ({
  type: 'finish',
  finishReason,
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
});
const text = (delta: string) => [
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta },
  { type: 'text-end', id: 't' },
  finish('stop'),
];

// Calls `lookup` for the first message, answers a tool result, and replies to the follow-up.
const model = {
  specificationVersion: 'v2',
  provider: 'test',
  modelId: 'rollback-parked-approval',
  supportedUrls: {},
  async doGenerate() {
    throw new Error('stream only');
  },
  async doStream({ prompt }: { prompt: Array<{ role: string; content: unknown }> }) {
    const last = prompt.at(-1);
    if (prompt.some(m => m.role === 'user' && JSON.stringify(m.content).includes('follow up'))) {
      return { stream: stream(text('FOLLOW_REPLY')) };
    }
    if (last?.role === 'tool') return { stream: stream(text('done')) };
    return {
      stream: stream([
        { type: 'tool-call', toolCallId: 'call-1', toolName: 'lookup', input: '{}' },
        finish('tool-calls'),
      ]),
    };
  },
};

const storage = new LibSQLStore({ id: `rollback-${role}`, url: process.env.STORAGE_URL! });
const agent = new Agent({
  id: 'rollback-agent',
  name: 'rollback-agent',
  instructions: 'Look things up.',
  model: model as any,
  memory: new Memory({ storage }),
  tools: { lookup },
  ...((role === 'owner' || process.env.REPLACEMENT_ENGINE === 'evented') && {
    durable: { executionEngine: 'evented' as const },
  }),
});
const controller = new AgentController<{ yolo?: boolean }>({
  id: 'rollback-controller',
  initialState: { yolo: true },
  modes: [{ id: 'build', name: 'Build', default: true, agent }],
});
const mastra = new Mastra({
  logger: false,
  agents: { agent },
  agentControllers: { controller },
  storage,
  pubsub: new RedisStreamsPubSub({ url: process.env.REDIS_URL, keyPrefix: process.env.KEY_PREFIX }),
});
await controller.init();
await mastra.startWorkers();

const within = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([promise, new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), ms))]);

if (role === 'owner') {
  const session = await controller.createSession(ids);
  await session.state.set({ yolo: false });
  session.subscribe(event => {
    if (event.type === 'tool_approval_required') console.info(`parked:${event.toolCallId}`);
  });
  void session.sendMessage({ content: 'Look it up.' }).catch(() => {});
  const keepAlive = setInterval(() => {}, 1000);
  // Deploys stop the old server gracefully, as the matrix rollback does.
  process.once('SIGTERM', () => {
    clearInterval(keepAlive);
    void mastra.shutdown().finally(() => process.exit(0));
  });
} else {
  const session = await controller.createSession({ ...ids, resumeOnly: true });
  const errors: string[] = [];
  session.subscribe(event => {
    if (event.type === 'error') errors.push((event.error as { id?: string }).id ?? event.error.message);
  });
  const deadline = Date.now() + 20_000;
  while (!session.approval.isArmed({ toolCallId: 'call-1' }) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const armed = session.approval.isArmed({ toolCallId: 'call-1' });
  const answer = session.respondToToolApproval({ decision: 'approve', toolCallId: 'call-1' });
  // The stopped server's thread lease outlives it until the TTL lapses, and a message sent inside that window
  // goes to the old run. Wait it out so this checks the approval, not that known window.
  await new Promise(resolve => setTimeout(resolve, Number(process.env.MASTRA_AGENT_THREAD_LEASE_TTL_MS) + 1_000));
  const sent = await within(
    session.sendMessage({ content: 'follow up' }).then(
      () => 'sent',
      (error: Error) => `failed: ${error.message}`,
    ),
    30_000,
  );
  const replyDeadline = Date.now() + 20_000;
  let replied = false;
  while (!replied && Date.now() < replyDeadline) {
    const messages = await session.thread.listMessages({ threadId: ids.threadId });
    replied = JSON.stringify(messages).includes('FOLLOW_REPLY');
    if (!replied) await new Promise(resolve => setTimeout(resolve, 200));
  }
  console.info(
    `result:${JSON.stringify({ armed, accepted: answer.accepted, errors, sent, replied, stillArmed: session.approval.isArmed({ toolCallId: 'call-1' }) })}`,
  );
  process.exit(0);
}
