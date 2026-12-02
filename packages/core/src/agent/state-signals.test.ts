import { describe, expect, it } from 'vitest';
import { MessageList } from './message-list';
import { applyStateSignal } from './state-signals';

const threadId = 'thread-1';
const stateId = 'browser';

describe('applyStateSignal', () => {
  // A message list built without a thread id holds signals without one.
  it('skips a state signal identical to the one already in a message list without a thread id', async () => {
    const messageList = new MessageList();
    const input = { id: stateId, cacheKey: 'browser:v1', contents: 'the browser state' };

    const first = await applyStateSignal({ input, threadId, messageList });
    expect(first.skipped).toBe(false);

    const second = await applyStateSignal({ input, threadId, messageList });
    expect(second).toMatchObject({ skipped: true, reason: 'unchanged' });
  });
});
