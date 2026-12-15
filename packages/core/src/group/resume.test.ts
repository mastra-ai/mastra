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
  return new MockLanguageModelV2({
    doStream: async () => {
      const step = steps[Math.min(i++, steps.length - 1)]!();
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream(step as never),
      };
    },
  });
};
const broken = () =>
  new MockLanguageModelV2({
    doStream: async () => {
      throw new Error('process died');
    },
  });

it('resumes a run that failed mid-way from a freshly loaded conversation', async () => {
  const storage = new InMemoryStore();
  const scout = (m: MockLanguageModelV2) =>
    new Agent({ id: 'scout', name: 'Scout', instructions: 'Research', model: m });
  const writer = (m: MockLanguageModelV2) =>
    new Agent({ id: 'writer', name: 'Writer', instructions: 'Write', model: m });
  const room = await Conversation.create({
    storage,
    resourceId: 'team',
    agents: {
      scout: scout(
        model([() => call('group_handoff', { to: 'writer' }), () => text('Competitors sync to the cloud.')]),
      ),
      writer: writer(broken()),
    },
  });
  await expect(
    room.post({ sender: 'abhi', content: '@scout research, then writer drafts', wait: true }),
  ).rejects.toThrow();

  const pending = await room.interrupted();
  expect(pending).toMatchObject({ queue: ['writer'], turns: 1, spoke: ['scout'] });

  const restored = await Conversation.load({
    storage,
    resourceId: 'team',
    id: room.id,
    agents: {
      scout: scout(model([() => text('should not speak')])),
      writer: writer(model([() => text('Relay: debug offline.')])),
    },
  });
  const resumed = await restored.resume();
  const messages = await resumed!.done;

  expect(messages.map(m => [m.sender, m.content])).toEqual([
    ['abhi', '@scout research, then writer drafts'],
    ['scout', 'Competitors sync to the cloud.'],
    ['writer', 'Relay: debug offline.'],
  ]);
  expect(await restored.interrupted()).toBeUndefined();
  expect(await restored.resume()).toBeUndefined();
});

it('clears the stored run when it finishes or is cancelled', async () => {
  const storage = new InMemoryStore();
  const room = await Conversation.create({
    storage,
    resourceId: 'team',
    agents: { scout: new Agent({ id: 'scout', name: 'Scout', instructions: 'R', model: model([() => text('Hi.')]) }) },
  });
  await room.post({ sender: 'abhi', content: '@scout hello', wait: true });
  expect(await room.interrupted()).toBeUndefined();

  const slow = new Agent({
    id: 'scout',
    name: 'Scout',
    instructions: 'R',
    model: new MockLanguageModelV2({ doStream: () => new Promise(() => {}) }),
  });
  const other = await Conversation.create({ storage, resourceId: 'team', agents: { scout: slow } });
  const { done, cancel } = await other.post({ sender: 'abhi', content: '@scout hello' });
  await new Promise(r => setTimeout(r, 20));
  expect(await other.interrupted()).toMatchObject({ queue: ['scout'], turns: 0 });
  cancel();
  await done.catch(() => {});
  expect(await other.interrupted()).toBeUndefined();
});
