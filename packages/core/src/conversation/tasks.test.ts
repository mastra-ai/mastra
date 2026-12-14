import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { expect, it } from 'vitest';
import { Agent } from '../agent';
import type { ConversationEvent } from '../group';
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
function scripted(steps: ((prompt: string) => object[])[]) {
  let i = 0;
  return new MockLanguageModelV2({
    doStream: async ({ prompt }) => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
      stream: convertArrayToReadableStream(steps[Math.min(i++, steps.length - 1)]!(JSON.stringify(prompt)) as never),
    }),
  });
}

it('lets agents assign shared tasks, wakes the assignee and persists the board across threads', async () => {
  const scout = new Agent({
    id: 'scout',
    name: 'Scout',
    instructions: 'Research',
    model: scripted([
      () => call('conversation_task_create', { content: 'Draft the Relay tagline', assignee: 'writer' }),
      () => text('Logged a task for @writer.'),
    ]),
  });
  const writer = new Agent({
    id: 'writer',
    name: 'Writer',
    instructions: 'Write',
    model: scripted([
      prompt => {
        const id = /\\"tasks\\":\[{\\"id\\":\\"([0-9a-f-]{36})\\"/.exec(prompt)?.[1];
        return call('conversation_task_update', { id, status: 'completed', result: 'Debug offline. Ship faster.' });
      },
      () => text('Done: Offline-first debugging for everyone.'),
    ]),
  });
  const options = { storage: new InMemoryStore(), resourceId: 'team', agents: { scout, writer } };
  const room = await Conversation.create(options);
  const events: ConversationEvent[] = [];
  room.subscribe(e => events.push(e));

  const replies = await room.send({ sender: 'abhi', content: '@scout who owns the tagline?' });
  expect(replies.map(m => m.sender)).toEqual(['abhi', 'scout', 'writer']);
  expect(replies[2]!.content).toBe('Completed "Draft the Relay tagline":\nDebug offline. Ship faster.');

  const [task] = await room.listTasks();
  expect(task).toMatchObject({
    content: 'Draft the Relay tagline',
    createdBy: 'scout',
    assignee: 'writer',
    status: 'completed',
    result: 'Debug offline. Ship faster.',
  });
  expect(replies[1]!.taskId).toBe(task!.id);
  expect(replies[2]!.taskId).toBe(task!.id);
  const restored = await Conversation.load({ ...options, id: room.id });
  expect(restored.messages.map(m => m.taskId)).toEqual([undefined, task!.id, task!.id]);
  expect(events.filter(e => e.type === 'task.updated').map(e => e.task.status)).toEqual(['pending', 'completed']);

  const thread = await room.branch({ messageId: replies[0]!.id });
  await thread.createTask({ actor: 'abhi', content: 'Review copy', assignee: 'scout' });
  const reloaded = await Conversation.load({ ...options, id: thread.id });
  expect((await reloaded.listTasks()).map(t => t.content)).toEqual(['Draft the Relay tagline', 'Review copy']);
  await expect(room.createTask({ actor: 'abhi', content: 'x', assignee: 'nobody' })).rejects.toThrow(
    'Unknown participant',
  );
});
