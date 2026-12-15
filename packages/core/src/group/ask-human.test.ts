import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { expect, it } from 'vitest';
import { Agent } from '../agent';
import { InMemoryStore } from '../storage/mock';
import { Conversation } from './index';

const finish = { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
const text = (delta: string) => [
  { type: 'text-start', id: 'x' },
  { type: 'text-delta', id: 'x', delta },
  { type: 'text-end', id: 'x' },
  finish,
];
const call = (toolName: string, input: object) => [
  { type: 'tool-call', toolCallId: toolName, toolCallType: 'function', toolName, input: JSON.stringify(input) },
  { ...finish, finishReason: 'tool-calls' },
];
const model = (steps: (() => object[])[]) => {
  let i = 0;
  const prompts: string[] = [];
  const m = new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      prompts.push(JSON.stringify(prompt));
      const step = steps[Math.min(i++, steps.length - 1)]!();
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream(step as never),
      };
    },
  });
  return Object.assign(m, { prompts });
};

it('pauses for a human answer across a reload, then the asker and queued agents continue', async () => {
  const storage = new InMemoryStore();
  const scoutModel = model([
    () => call('group_ask_human', { content: 'Is Relay offline-only?' }),
    () => text(''),
    () => text('Got it: offline-only. Writer, go ahead.'),
  ]);
  const writerModel = model([() => text('Relay: debug anywhere, no network needed.')]);
  const agents = {
    scout: new Agent({ id: 'scout', name: 'Scout', instructions: 'Research', model: scoutModel }),
    writer: new Agent({ id: 'writer', name: 'Writer', instructions: 'Write', model: writerModel }),
  };
  const room = await Conversation.create({ storage, resourceId: 'team', agents });
  const events: string[] = [];
  room.subscribe(e => e.type === 'human.requested' && events.push(`${e.handle}:${e.question}`));

  await room.post({ sender: 'abhi', content: '@scout research, @writer draft after', wait: true });
  expect(events).toEqual(['scout:Is Relay offline-only?']);
  expect(writerModel.prompts).toHaveLength(0);
  expect((await room.interrupted())?.waiting?.handle).toBe('scout');
  expect(await room.resume()).toBeUndefined();

  const restored = await Conversation.load({ storage, resourceId: 'team', id: room.id, agents });
  const replies = await restored.post({ sender: 'abhi', content: 'Yes, offline-only.', wait: true });

  expect(replies.map(m => [m.sender, m.content])).toEqual([
    ['abhi', 'Yes, offline-only.'],
    ['scout', 'Got it: offline-only. Writer, go ahead.'],
    ['writer', 'Relay: debug anywhere, no network needed.'],
  ]);
  expect(scoutModel.prompts.at(-1)).toContain('Yes, offline-only.');
  expect(await restored.interrupted()).toBeUndefined();
});
