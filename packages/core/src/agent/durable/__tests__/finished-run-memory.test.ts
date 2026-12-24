import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import { createDurableAgent } from '../create-durable-agent';
import { getRunRegistryEntry } from '../run-registry';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

async function collect() {
  for (let i = 0; i < 5; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
    gc();
  }
}

function streamOf(parts: any[]) {
  return {
    stream: convertArrayToReadableStream([{ type: 'stream-start', warnings: [] }, ...parts]),
    rawCall: { rawPrompt: null, rawSettings: {} },
  };
}

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const textParts = [
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: 'Hello' },
  { type: 'text-end', id: 't' },
  { type: 'finish', finishReason: 'stop', usage },
];
const toolParts = [
  { type: 'tool-call', toolCallId: 'call-1', toolName: 'send', input: '{}' },
  { type: 'finish', finishReason: 'tool-calls', usage },
];

function createTestAgent(callsTool = false) {
  const send = createTool({
    id: 'send',
    description: 'Send it',
    inputSchema: z.object({}),
    requireApproval: true,
    execute: async () => 'sent',
  });
  const agent = createDurableAgent({
    agent: new Agent({
      id: 'a',
      name: 'a',
      instructions: 'Be brief.',
      model: new MockLanguageModelV2({
        doStream: async ({ prompt }) =>
          streamOf(callsTool && !prompt.some(message => message.role === 'tool') ? toolParts : textParts),
      }),
      ...(callsTool ? { tools: { send } } : {}),
    }),
    pubsub: new EventEmitterPubSub(),
    cleanupTimeoutMs: 60_000,
  });
  const mastra = new Mastra({ agents: { a: agent as any }, storage: new InMemoryStore(), logger: false });
  return { agent, mastra };
}

type TestAgent = ReturnType<typeof createTestAgent>['agent'];

async function startRun(agent: TestAgent) {
  const { runId, output } = await agent.stream('hi');
  await output.text;
  return { runId, output: new WeakRef(output) };
}

async function observeRun(agent: TestAgent) {
  const { runId } = await startRun(agent);
  const { output } = await agent.observe(runId);
  await output.text;
  return { runId, output: new WeakRef(output) };
}

async function resumeRun(agent: TestAgent) {
  const suspended = await agent.stream('hi', { closeOnSuspend: true });
  for await (const _ of suspended.fullStream);
  const { runId, output } = await agent.resume(suspended.runId, { approved: true });
  await output.text;
  return { runId, output: new WeakRef(output) };
}

describe('memory held by finished durable runs', () => {
  it.each([
    { path: 'stream()', run: startRun, callsTool: false },
    { path: 'observe()', run: observeRun, callsTool: false },
    { path: 'resume()', run: resumeRun, callsTool: true },
  ])(
    'releases the output of $path before the cleanup timeout and still replays the run',
    async ({ run, callsTool }) => {
      const { agent } = createTestAgent(callsTool);
      const runs = [];
      for (let i = 0; i < 5; i++) runs.push(await run(agent));
      await collect();

      // The latest run can stay reachable from the last async frame.
      expect(runs.filter(r => r.output.deref()).length).toBeLessThanOrEqual(1);

      const replay = await agent.observe(runs[0]!.runId);
      expect(await replay.output.text).toBe('Hello');
      replay.cleanup();
    },
  );

  it('drops the last step signal listener when the step ends', async () => {
    const { agent, mastra } = createTestAgent();
    const { runId } = await startRun(agent);

    const entry = getRunRegistryEntry(runId, mastra);
    expect(entry?.subscribePendingSignals).toBeDefined();
    expect(entry?.stopStepSignalListener).toBeUndefined();
  });
});
