import { describe, expect, it } from 'vitest';
import { MessageList } from '../index';

describe('MessageList { messages } wrapper input (#32514)', () => {
  it('explains that the messages array should be passed directly', () => {
    const list = new MessageList();
    expect(() => list.add({ messages: [{ role: 'user', content: 'hi' }] } as any, 'input')).toThrow(
      /instead of a message\. Pass the messages array directly/,
    );
  });

  it('still accepts a normal message', () => {
    const list = new MessageList();
    list.add({ role: 'user', content: 'hi' }, 'input');
    expect(list.get.all.db()).toHaveLength(1);
  });
});
