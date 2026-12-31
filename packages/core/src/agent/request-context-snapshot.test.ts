import { describe, it, expect } from 'vitest';

import { CHAT_CHANNEL_RENDER_CONTEXT_KEY } from '../channels/output-processor';
import { MASTRA_THREAD_ID_KEY, RequestContext } from '../request-context';
import { restoreRequestContext, snapshotRequestContextEntries } from './request-context-snapshot';

describe('snapshotRequestContextEntries', () => {
  it('omits the channel render context so a replica never restores a method-less husk (#31310)', () => {
    // A live render context carries platform adapters, the chat-SDK thread and
    // bound driver callbacks. It is per-run state, so a snapshot must not carry
    // it: JSON drops every method and a resumed run would call
    // `render.wrapStream` on the husk.
    const renderContext = {
      platform: 'slack',
      adapter: { name: 'slack' },
      wrapStream: () => {},
      onApprovalPosted: () => {},
    };
    const ctx = new RequestContext<unknown>([
      ['userId', 'u1'],
      [CHAT_CHANNEL_RENDER_CONTEXT_KEY, renderContext],
    ]);

    const snapshot = snapshotRequestContextEntries(ctx);

    expect(snapshot).toEqual({ userId: 'u1' });
    expect(snapshot).not.toHaveProperty(CHAT_CHANNEL_RENDER_CONTEXT_KEY);
  });

  it('still persists the thread id a resumed run needs to rebuild from', () => {
    const ctx = new RequestContext<unknown>([
      [MASTRA_THREAD_ID_KEY, 'thread-1'],
      ['userId', 'u1'],
    ]);

    expect(snapshotRequestContextEntries(ctx)).toEqual({ [MASTRA_THREAD_ID_KEY]: 'thread-1', userId: 'u1' });
  });

  it('restores the method-less husk from a snapshot written before the render key was excluded (#31310)', () => {
    // Why the output processor also needs a guard: snapshots written before this
    // fix already contain the JSON husk, and restoring returns it verbatim.
    const legacySnapshot = { [CHAT_CHANNEL_RENDER_CONTEXT_KEY]: { platform: 'slack', adapter: { name: 'slack' } } };

    const restored = restoreRequestContext(legacySnapshot);
    const husk = Object.fromEntries(restored.entries())[CHAT_CHANNEL_RENDER_CONTEXT_KEY] as { wrapStream?: unknown };

    expect(husk).toBeDefined();
    expect(typeof husk.wrapStream).toBe('undefined');
  });
});

describe('restoreRequestContext', () => {
  it('acts as a resuming caller who sets only the legacy user key, on a run the auth middleware started', () => {
    // The server auth middleware writes `mastra__user` and the legacy `user` alias. A host that answers an
    // approval in code (Mastra Code's controller, for one) writes only `user`. The starter's alias is dropped
    // as live identity, so the resumer's alias must take its place rather than leave the run with no user.
    const alice = { id: 'alice' };
    const bob = { id: 'bob' };
    const entries = { mastra__user: alice, user: alice, marker: 'A' };
    const resumer = new RequestContext<unknown>([['user', bob]]);

    const restored = restoreRequestContext(entries, resumer);

    expect(restored.get('user')).toEqual(bob);
    expect(restored.get('mastra__user')).toBeUndefined();
    expect(restored.get('marker')).toBe('A');
  });

  it('never acts as the starting caller when the resume has no user', () => {
    const alice = { id: 'alice' };
    const restored = restoreRequestContext({ mastra__user: alice, user: alice }, new RequestContext());

    expect(restored.get('user')).toBeUndefined();
    expect(restored.get('mastra__user')).toBeUndefined();
  });

  it('keeps an app-defined user key when no auth middleware wrote one', () => {
    const restored = restoreRequestContext({ user: 'app-value' }, new RequestContext());

    expect(restored.get('user')).toBe('app-value');
  });

  it("keeps the run's memory context the snapshot leaves out (COR-1795)", () => {
    // A worker that rebuilds a run's processors from the snapshot must still find the run's thread:
    // a channel processor posts the approval card to it.
    const memory = { thread: { id: 'thread-1' }, resourceId: 'user-1' };
    const runLevel = new RequestContext<unknown>([['MastraMemory', memory]]);

    const restored = restoreRequestContext({ tenant: 't' }, runLevel);

    expect(restored.get('MastraMemory')).toBe(memory);
    expect(restored.get('tenant')).toBe('t');
  });
});
