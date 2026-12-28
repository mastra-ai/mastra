import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { describe, expect, it } from 'vitest';
import { withoutHiddenSignals } from '../hidden-signals';

const message = (
  id: string,
  role: MastraDBMessage['role'],
  metadata: MastraDBMessage['content']['metadata'] = {},
): MastraDBMessage => ({
  id,
  role,
  createdAt: new Date('2026-12-15T09:30:00.000Z'),
  threadId: 'thread-1',
  resourceId: 'user-1',
  content: { format: 2, parts: [{ type: 'text', text: id }], metadata },
});

const scopesSnapshot = message('scopes', 'signal', {
  signal: {
    type: 'state',
    tagName: 'knowledge-scopes',
    metadata: { state: { id: 'knowledge-scopes', mode: 'snapshot' } },
  },
});
const scopesUpdate = message('scopes-update', 'signal', {
  signal: {
    type: 'state',
    tagName: 'knowledge-scopes-update',
    metadata: { state: { id: 'knowledge-scopes', mode: 'delta' } },
  },
});
const introduction = message('intro', 'signal', {
  signal: {
    type: 'notification',
    tagName: 'notification',
    attributes: { kind: 'agent.introduction', source: 'Mastra' },
    metadata: { notification: { signal: 'notification', kind: 'agent.introduction' } },
  },
});
const scheduled = message('schedule', 'signal', {
  signal: {
    type: 'notification',
    tagName: 'notification',
    attributes: { kind: 'schedule.run' },
    metadata: { notification: { signal: 'notification', kind: 'schedule.run' } },
  },
});
const reply = message('reply', 'assistant');

const ids = (messages: MastraDBMessage[]) => messages.map(({ id }) => id);

describe('withoutHiddenSignals', () => {
  it('drops a state by its id, snapshots and updates alike, and a notification by its kind', () => {
    const all = [introduction, scopesSnapshot, scheduled, scopesUpdate, reply];

    expect(ids(withoutHiddenSignals(all, ['knowledge-scopes', 'agent.introduction']))).toEqual(['schedule', 'reply']);
  });

  it('keeps every message, and the same array, when nothing is hidden', () => {
    const all = [scopesSnapshot, reply];

    expect(withoutHiddenSignals(all, [])).toBe(all);
  });

  it('never drops a non-signal message that shares a name', () => {
    const named = message('named', 'assistant', { signal: { tagName: 'knowledge-scopes' } });

    expect(ids(withoutHiddenSignals([named], ['knowledge-scopes']))).toEqual(['named']);
  });
});
