import { expect, it } from 'vitest';
import { createSignal } from '../signals';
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

it('does not claim a changed parked row after saving and reloading the question', () => {
  const list = new MessageList({ threadId: 't' });
  list.add(message('question', 'user', 99), 'input');
  list.add(message('parked', 'assistant', 100), 'memory');
  expect(list.drainUnsavedMessages().map(m => m.id)).toEqual(['question']);
  const changed = message('parked', 'assistant', 100);
  changed.content.parts.push({ type: 'text', text: 'completed' });
  list.add(changed, 'memory');
  list.add(message('answer', 'assistant', 101), 'response');
  expect(list.get.response.db().map(m => m.id)).toEqual(['answer']);
});

it.each(['old', 'new'])('recognizes a changed stored copy of the %s response ID after rotation', which => {
  const list = new MessageList({ threadId: 't' });
  list.add(message('before', 'assistant', 100), 'response');
  const next = list.rotateResponseMessageId('before');
  if (which === 'new') list.add(message(next, 'assistant', 101), 'response');
  const saved = list.drainUnsavedMessages().at(-1)!;
  const copy = structuredClone(saved);
  copy.content.parts.push({ type: 'text', text: 'updated' });
  list.add(copy, 'memory');
  if (which === 'old') {
    list.add(message('other', 'assistant', 102), 'memory');
    list.add(message(next, 'assistant', 103), 'response');
  } else {
    list.add(message('later-step', 'assistant', 103), 'response');
  }
  expect(list.get.response.db().map(m => m.id)).toEqual([next]);
});

it.each(['user', 'reactive'] as const)('separates the first reply to a %s signal from a later stored reply', type => {
  const list = new MessageList({ threadId: 't' });
  list.addSignal(createSignal({ type, contents: 'question' }));
  const time = list.drainUnsavedMessages()[0]!.createdAt.getTime();
  list.add(message('parked', 'assistant', time + 1), 'memory');
  list.add(message('answer', 'assistant', time + 2), 'response');
  expect(list.get.response.db().map(m => m.id)).toEqual(['answer']);
});

it.each(['tool', 'assistant'] as const)('keeps a reply to client %s input out of a later stored row', role => {
  const list = new MessageList({ threadId: 't' });
  if (role === 'assistant') list.add(message('input', 'assistant', 99), 'input');
  else
    list.add(
      {
        role: 'tool',
        content: [
          { type: 'tool-result', toolName: 'client', toolCallId: 'client1', output: { type: 'text', value: 'result' } },
        ],
      },
      'input',
    );
  const time = list.drainUnsavedMessages()[0]!.createdAt.getTime();
  list.add(message('other', 'assistant', time + 1), 'memory');
  list.add(message('answer', 'assistant', time + 2), 'response');
  expect(list.get.response.db().map(m => m.id)).toEqual(['answer']);
});
