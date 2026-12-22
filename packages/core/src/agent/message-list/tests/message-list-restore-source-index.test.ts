import { describe, expect, it } from 'vitest';
import type { MastraDBMessage } from '../../types';
import { MessageList } from '../index';
import type { SerializedMessageListState } from '../state/MessageStateManager';

/**
 * Restoring a durable agent run used to scan the whole history once per saved
 * source id. On a long thread that made resume slower as the square of the
 * history length (#32481).
 */

function textOf(message: MastraDBMessage): string {
  const content = message.content as { parts?: Array<{ type?: string; text?: string }> } | string;
  if (typeof content === 'string') return content;
  return content.parts?.find(part => part.type === 'text')?.text ?? '';
}

function setText(message: { content: MastraDBMessage['content'] }, text: string) {
  const content = message.content as { parts?: Array<{ type?: string; text?: string }> } | string;
  if (typeof content === 'string') {
    message.content = text as MastraDBMessage['content'];
    return;
  }
  const part = content.parts?.find(entry => entry.type === 'text');
  if (part) {
    part.text = text;
    return;
  }
  message.content = {
    format: 2,
    parts: [{ type: 'text', text }],
  } as MastraDBMessage['content'];
}

function emptyState(): SerializedMessageListState {
  return new MessageList().serialize();
}

describe('restoring a saved message list (#32481)', () => {
  it('keeps saved source order, skips missing ids, and uses the first copy of a duplicate id', () => {
    const list = new MessageList()
      .add({ id: 'm1', role: 'user', content: 'remembered first' }, 'memory')
      .add({ id: 'm2', role: 'assistant', content: 'remembered second' }, 'memory')
      .add({ id: 'i1', role: 'user', content: 'new input' }, 'input')
      .add({ id: 'r1', role: 'assistant', content: 'new response' }, 'response')
      .add({ id: 'c1', role: 'user', content: 'context note' }, 'context');

    const state = list.serialize();
    state.memoryMessages = ['m2', 'missing', 'm1', 'm2'];
    state.newUserMessages = ['i1', 'nope', 'i1'];
    state.newResponseMessages = ['absent', 'r1'];
    state.userContextMessages = ['c1', 'missing-context'];
    state.memoryMessagesPersisted = ['m1', 'gone'];
    state.newUserMessagesPersisted = ['i1'];
    state.newResponseMessagesPersisted = ['r1', 'r1'];
    state.userContextMessagesPersisted = ['missing-context', 'c1'];

    const duplicate = structuredClone(state.messages.find(message => message.id === 'm1')!);
    setText(duplicate, 'later copy of m1');
    state.messages.push(duplicate);

    const restored = new MessageList().deserialize(state);
    const again = restored.serialize();

    expect(restored.get.all.db().map(message => message.id)).toEqual(['m1', 'm2', 'i1', 'r1', 'c1', 'm1']);
    expect(again.memoryMessages).toEqual(['m2', 'm1']);
    expect(again.newUserMessages).toEqual(['i1']);
    expect(again.newResponseMessages).toEqual(['r1']);
    expect(again.userContextMessages).toEqual(['c1']);
    expect(again.memoryMessagesPersisted).toEqual(['m1']);
    expect(again.newUserMessagesPersisted).toEqual(['i1']);
    expect(again.newResponseMessagesPersisted).toEqual(['r1']);
    expect(again.userContextMessagesPersisted).toEqual(['c1']);

    // Source membership is by message object. The first m1 is the one that was saved.
    expect(restored.get.remembered.db().map(textOf)).toEqual(['remembered first', 'remembered second']);
    expect(restored.get.input.db().map(textOf)).toEqual(['new input']);
    expect(restored.get.response.db().map(textOf)).toEqual(['new response']);
    expect(restored.getPersisted.remembered.db().map(textOf)).toEqual(['remembered first']);
  });

  it('does not scan the history once per saved source id', () => {
    const count = 400;
    const ids = Array.from({ length: count }, (_, index) => `m${index}`);
    const reversed = [...ids].reverse();
    const state: SerializedMessageListState = {
      ...emptyState(),
      messages: ids.map((id, index) => ({
        id,
        role: 'user',
        content: { format: 2, parts: [{ type: 'text', text: id }] },
        createdAt: new Date(index).toISOString(),
      })),
      memoryMessages: reversed,
      newUserMessages: reversed,
      newResponseMessages: reversed,
      userContextMessages: reversed,
      memoryMessagesPersisted: reversed,
      newUserMessagesPersisted: reversed,
      newResponseMessagesPersisted: reversed,
      userContextMessagesPersisted: reversed,
    };

    let finds = 0;
    const originalFind = Array.prototype.find;
    Array.prototype.find = function (this: unknown[], ...args: Parameters<typeof originalFind>) {
      finds++;
      return originalFind.apply(this, args);
    };

    try {
      const restored = new MessageList().deserialize(state);
      expect(restored.serialize().memoryMessages).toEqual(reversed);
      expect(restored.get.all.db()).toHaveLength(count);
    } finally {
      Array.prototype.find = originalFind;
    }

    // The old restore called find once per id in each of the eight source lists.
    expect(finds).toBeLessThan(count);
  });
});
