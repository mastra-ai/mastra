import { expect, it } from 'vitest';
import type { MastraDBMessage } from './types';
import { MessageList } from './index';

function message(id: string, role: 'user' | 'assistant', time: number): MastraDBMessage {
  return {
    id,
    threadId: 't',
    role,
    createdAt: new Date(time),
    content: { format: 2, parts: [{ type: 'text', text: id }] },
  };
}

it.each([99, 100])('keeps a first reply separate when the question at %i sorts before the parked reply', time => {
  const list = new MessageList({ threadId: 't' });
  list.add([message('question', 'user', time)], 'input');
  // An input read back from storage keeps its timestamp even on a tie.
  if (time === 100) list.add([message('question', 'user', time)], 'memory');
  list.drainUnsavedMessages();
  const parked = message('parked', 'assistant', 100);
  parked.content.parts.push({
    type: 'tool-invocation',
    toolInvocation: { toolCallId: 'c1', toolName: 'guarded', args: {}, state: 'call' },
  });
  const before = structuredClone(parked);
  list.add([parked], 'memory');
  list.add([message('answer', 'assistant', 101)], 'response');
  expect(list.get.all.db().find(m => m.id === 'parked')?.content).toEqual(before.content);
  expect(list.drainUnsavedMessages().map(m => m.id)).toEqual(['answer']);
});
