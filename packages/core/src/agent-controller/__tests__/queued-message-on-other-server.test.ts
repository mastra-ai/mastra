import { expect, it } from 'vitest';
import { Agent } from '../../agent';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage/mock';
import { MastraLanguageModelV2Mock, simulateReadableStream } from '../../test-utils/llm-mock';
import { AgentController } from '../agent-controller';
import { createMockWorkspace } from '../test-utils';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

/** Storage that several servers share, as Postgres is. */
function sharedStorage() {
  const storage = new InMemoryStore();
  Object.defineProperty(storage.stores.memory, '__inMemoryDb', { value: undefined });
  Object.defineProperty(storage.stores.memory, 'pendingSignalsSharedAcrossProcesses', { value: true });
  Object.defineProperty(storage.stores.workflows, '__inMemoryDb', { value: undefined });
  return storage;
}

// The other server never saw the session, so it has to rebuild the session's tools and mode. (#32782)
it('a message a session queued has its tools and mode when another server answers it', async () => {
  const storage = sharedStorage();
  const calls: Array<{ server: string; tools: string[]; prompt: string }> = [];
  let finishFirst!: () => void;
  const firstMayFinish = new Promise<void>(resolve => (finishFirst = resolve));

  const startServer = (server: string) => {
    const agent = new Agent({
      id: 'lead',
      name: 'Lead',
      instructions: 'Delegate.',
      model: new MastraLanguageModelV2Mock({
        doStream: async ({ prompt, tools }: { prompt: unknown; tools?: Array<{ name: string }> }) => {
          calls.push({ server, tools: (tools ?? []).map(tool => tool.name), prompt: JSON.stringify(prompt) });
          if (calls.length === 1) await firstMayFinish;
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: simulateReadableStream({
              chunks: [
                { type: 'stream-start', warnings: [] },
                { type: 'text-start', id: 't' },
                { type: 'text-delta', id: 't', delta: 'ok' },
                { type: 'text-end', id: 't' },
                { type: 'finish', finishReason: 'stop', usage },
              ],
            }),
          };
        },
      } as never),
      memory: new MockMemory({ storage }),
      durable: { executionEngine: 'default' },
    });
    const controller = new AgentController({
      id: 'coding',
      agent,
      workspace: createMockWorkspace(),
      modes: [
        { id: 'lead', name: 'Lead', default: true, defaultModelId: 'm', instructions: 'Lead mode rules.' },
        { id: 'plan', name: 'Plan', defaultModelId: 'm', instructions: 'Plan mode rules.' },
      ],
      subagents: [{ id: 'researcher', name: 'Researcher', description: 'Research.', instructions: 'Research.' }],
    } as never);
    const mastra = new Mastra({
      agents: { lead: agent },
      agentControllers: { controller },
      storage,
      pubsub: new EventEmitterPubSub(),
      logger: false,
    });
    return { mastra, controller };
  };

  const one = startServer('one');
  const two = startServer('two');
  try {
    await one.controller.init();
    await two.controller.init();
    const session = await one.controller.createSession({ id: 'session', ownerId: 'owner', resourceId: 'team' });
    await session.thread.create();
    await session.mode.switch({ modeId: 'plan' });
    const threadId = session.thread.requireId();

    const first = await two.mastra.getAgent('lead').stream('first', { memory: { thread: threadId, resource: 'team' } });
    void Promise.resolve(first.consumeStream()).catch(() => {});
    await expect.poll(() => calls.length, { timeout: 10_000 }).toBe(1);
    expect(calls[0]!.tools).not.toContain('subagent');

    void session.queueMessage({ content: 'from the session' }).catch(() => {});
    const store = (await storage.getStore('memory'))!;
    await expect.poll(async () => (await store.listPendingSignals({ threadId })).length, { timeout: 10_000 }).toBe(1);
    finishFirst();

    await expect.poll(() => calls.length, { timeout: 10_000 }).toBe(2);
    expect(calls[1]!.server).toBe('two');
    expect(calls[1]!.tools).toContain('subagent');
    expect(calls[1]!.prompt).toContain('Plan mode rules.');
    expect(calls[1]!.prompt).toContain('from the session');
  } finally {
    await one.mastra.shutdown();
    await two.mastra.shutdown();
  }
}, 30_000);
