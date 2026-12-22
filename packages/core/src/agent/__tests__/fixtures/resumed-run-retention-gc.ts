import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { z } from 'zod';

import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage/mock';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';

const gc = (globalThis as typeof globalThis & { gc?: () => void }).gc;
if (!gc) throw new Error('GC is not exposed');

let collected = 0;
const finalizer = new FinalizationRegistry(() => {
  collected++;
});

let calls = 0;
const agent = new Agent({
  id: 'resumed-run-retention-agent',
  name: 'Resumed run retention test',
  instructions: 'Test',
  memory: new MockMemory(),
  tools: {
    lookup: createTool({
      id: 'lookup',
      description: 'Looks something up',
      inputSchema: z.object({ query: z.string() }),
      requireApproval: true,
      execute: async () => ({ found: true }),
    }),
  },
  model: new MockLanguageModelV2({
    doStream: async () => {
      calls++;
      const parts =
        calls % 2 === 1
          ? [
              { type: 'stream-start', warnings: [] },
              { type: 'tool-call', toolCallId: `call-${calls}`, toolName: 'lookup', input: '{"query":"a"}' },
              {
                type: 'finish',
                finishReason: 'tool-calls',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              },
            ]
          : [
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 'text-1' },
              { type: 'text-delta', id: 'text-1', delta: 'Done' },
              { type: 'text-end', id: 'text-1' },
              { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
            ];
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream(parts as any[]),
      };
    },
  }),
});
new Mastra({ agents: { agent }, logger: false, storage: new InMemoryStore() });

const memory = { thread: 'thread-1', resource: 'user-1' };
for (let turn = 1; turn <= 2; turn++) {
  const suspended = await agent.stream(`message ${turn}`, { memory });
  await suspended.consumeStream();
  if ((await suspended.finishReason) !== 'suspended') throw new Error(`Turn ${turn}: the run did not suspend`);

  // The resume's request context goes out of scope once the resumed run finishes.
  await (async () => {
    const requestContext = new RequestContext();
    finalizer.register(requestContext, undefined);
    const resumed = await agent.resumeStream(
      { approved: true },
      { runId: suspended.runId, toolCallId: `call-${calls}`, memory, requestContext },
    );
    await resumed.consumeStream();
    if ((await resumed.text) !== 'Done') throw new Error(`Turn ${turn}: the resumed run did not finish`);
  })();

  for (let attempt = 0; attempt < 100 && collected < turn; attempt++) {
    gc();
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  if (collected < turn) throw new Error(`Turn ${turn}: a finished resume kept its request context alive`);
}

process.send?.('ok');
