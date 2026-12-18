import { describe, expect, it, vi } from 'vitest';

import { RemoteController } from './remote-controller.js';
import { RemoteSession } from './remote-session.js';

const address = { url: 'https://factory.test', session: { token: 't', orgId: 'o' } };

function fakeRemote() {
  let onEvent: (event: any) => void = () => {};
  let onReconnect: () => void = () => {};
  const remote = {
    create: vi.fn(async () => {}),
    state: vi.fn(async () => ({
      threadId: 'thread-1',
      modeId: 'build',
      modelId: 'anthropic/claude-opus-4-5',
      running: false,
      settings: { yolo: true, thinkingLevel: 'high', notifications: 'off', smartEditing: true },
      tokenUsage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    })),
    getPermissions: vi.fn(async () => ({ categories: { execute: 'ask' }, tools: {} })),
    setPermissionForCategory: vi.fn(async () => {}),
    approveTool: vi.fn(async (): Promise<any> => ({ accepted: true })),
    respondToToolSuspension: vi.fn(async () => {}),
    subscribe: vi.fn(async (options: { onEvent: (event: any) => void; onReconnect?: () => void }) => {
      onEvent = options.onEvent;
      onReconnect = options.onReconnect ?? (() => {});
      return { unsubscribe: vi.fn() };
    }),
    sendMessage: vi.fn(async () => {}),
    followUp: vi.fn(async () => {}),
    switchModel: vi.fn(async () => {}),
    setState: vi.fn(async () => {}),
  };
  return { remote, emit: (event: any) => onEvent(event), reconnect: () => onReconnect() };
}

async function connected() {
  const { remote, emit, reconnect } = fakeRemote();
  const session = new RemoteSession(address, 'res-1', remote as any);
  await session.connect();
  return { session, remote, emit, reconnect };
}

describe('RemoteSession', () => {
  it('is addressed by its session id and works on the resource the Factory reports', async () => {
    const { remote } = fakeRemote();
    remote.create.mockResolvedValueOnce({ sessionId: 'res-1', resourceId: 'factory-1' } as any);
    const session = new RemoteSession(address, 'res-1', remote as any);
    await session.connect();
    expect(session.identity.getId()).toBe('res-1');
    expect(session.identity.getResourceId()).toBe('factory-1');
    expect(remote.create).toHaveBeenCalledWith();
  });

  it('hydrates settings, token usage, and permission rules', async () => {
    const { session } = await connected();
    expect(session.state.get()).toMatchObject({ yolo: true, thinkingLevel: 'high' });
    expect(session.getTokenUsage()).toMatchObject({ totalTokens: 15 });
    expect(session.permissions.getRules()).toEqual({ categories: { execute: 'ask' }, tools: {} });
  });

  it('mirrors the thread\'s "Always allow" grants and re-reads them when they can change', async () => {
    const { session, remote, emit } = await connected();
    expect(session.getGrants()).toEqual({ categories: [], tools: [] });

    const withGrant = { categories: {}, tools: {}, grants: { categories: ['edit'], tools: ['execute'] } };
    remote.getPermissions.mockResolvedValue(withGrant as any);
    session.respondToToolApproval({ decision: 'always_allow_category', toolCallId: 'call-1' });
    await vi.waitFor(() => expect(session.getGrants()).toEqual({ categories: ['edit'], tools: ['execute'] }));

    remote.getPermissions.mockResolvedValue({ categories: {}, tools: {} } as any);
    emit({ type: 'thread_changed', threadId: 'thread-2' });
    await vi.waitFor(() => expect(session.getGrants()).toEqual({ categories: [], tools: [] }));

    remote.getPermissions.mockResolvedValue(withGrant as any);
    emit({ type: 'state_changed', state: { yolo: false } });
    await vi.waitFor(() => expect(session.getGrants().categories).toEqual(['edit']));

    (remote as any).revokeCategoryGrant = vi.fn(async () => ({ revoked: true }));
    remote.getPermissions.mockResolvedValue({ categories: {}, tools: {} } as any);
    await expect(session.revokeCategoryGrant('edit')).resolves.toBe(true);
    expect((remote as any).revokeCategoryGrant).toHaveBeenCalledWith('edit');
    expect(session.getGrants().categories).toEqual([]);
  });

  it('re-reads grants after the event stream reconnects, since missed thread changes are not replayed', async () => {
    const { session, remote, reconnect } = await connected();
    remote.getPermissions.mockResolvedValue({
      categories: {},
      tools: {},
      grants: { categories: ['edit'], tools: [] },
    } as any);
    reconnect();
    await vi.waitFor(() => expect(session.getGrants().categories).toEqual(['edit']));
  });

  it('keeps the newest grants when overlapping re-reads finish out of order', async () => {
    const { session, remote, emit } = await connected();
    let releaseOld!: (value: any) => void;
    remote.getPermissions.mockImplementationOnce(() => new Promise(resolve => (releaseOld = resolve)) as any);
    remote.getPermissions.mockResolvedValueOnce({
      categories: {},
      tools: {},
      grants: { categories: [], tools: [] },
    } as any);
    emit({ type: 'thread_changed', threadId: 'thread-2' });
    emit({ type: 'state_changed', state: { yolo: false } });
    await vi.waitFor(() => expect(remote.getPermissions).toHaveBeenCalledTimes(3));
    releaseOld({ categories: {}, tools: {}, grants: { categories: ['edit'], tools: [] } });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(session.getGrants().categories).toEqual([]);
  });

  it('keeps an applied grant change apart from a failed re-read of the grants', async () => {
    const { session, remote } = await connected();
    const errors: string[] = [];
    session.subscribe(event => {
      if (event.type === 'error') errors.push(String((event as any).error?.message ?? (event as any).error));
    });
    remote.getPermissions.mockRejectedValue(new Error('network down'));

    (remote as any).revokeCategoryGrant = vi.fn(async () => ({ revoked: true }));
    await expect(session.revokeCategoryGrant('edit')).resolves.toBe(true);

    session.respondToToolApproval({ decision: 'always_allow_category', toolCallId: 'call-1' });
    await vi.waitFor(() => expect(remote.getPermissions).toHaveBeenCalledTimes(3));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(errors).toEqual([]);
  });

  it('resolves the mode name and metadata from the controller modes', async () => {
    const { session } = await connected();
    session.setModes([{ id: 'build', name: 'Build', metadata: { color: '#fff' } } as any]);
    expect(session.mode.resolve()).toMatchObject({ name: 'Build', metadata: { color: '#fff' } });
  });

  it('forwards attachments with a sent message', async () => {
    const { session, remote } = await connected();
    const files = [{ data: 'aGk=', mediaType: 'text/plain', filename: 'a.txt' }];
    session.sendSignal({ type: 'user', content: 'see file', files } as any);
    expect(remote.sendMessage).toHaveBeenCalledWith({ content: 'see file', files });
  });

  it('lets callers await abort until the Factory abort request settles', async () => {
    const { session, remote } = await connected();
    let stop!: () => void;
    (remote as any).abort = vi.fn(() => new Promise<void>(resolve => (stop = resolve)));
    let settled = false;
    const done = session.abort().then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    stop();
    await done;
    expect(settled).toBe(true);
  });

  it('resolves abort and reports an error event when the Factory abort fails', async () => {
    const { session, remote } = await connected();
    (remote as any).abort = vi.fn(async () => {
      throw new Error('gone');
    });
    const listener = vi.fn();
    session.subscribe(listener);
    await expect(session.abort()).resolves.toBeUndefined();
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('resolves abort when the Factory abort fails and a subscriber throws, and still calls later subscribers', async () => {
    const { session, remote } = await connected();
    (remote as any).abort = vi.fn(async () => {
      throw new Error('gone');
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    session.subscribe(() => {
      throw new Error('listener broke');
    });
    const later = vi.fn();
    session.subscribe(later);
    await expect(session.abort()).resolves.toBeUndefined();
    expect(later).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    errorSpy.mockRestore();
  });

  it('surfaces a rejected tool approval as an error event', async () => {
    const { session, remote } = await connected();
    remote.approveTool.mockResolvedValueOnce({ accepted: false, reason: 'not_pending' });
    const listener = vi.fn();
    session.subscribe(listener);
    session.respondToToolApproval({ decision: 'approve', toolCallId: 'call-1' });
    await vi.waitFor(() => expect(listener).toHaveBeenCalled());
    expect(listener.mock.calls[0][0].type).toBe('error');
    expect(listener.mock.calls[0][0].error.message).toContain('not_pending');
  });

  it('forwards "always allow" to the Factory as a thread grant, not a session policy', async () => {
    const { session, remote } = await connected();
    session.respondToToolApproval({ decision: 'always_allow_category', toolCallId: 'call-1' });
    await vi.waitFor(() =>
      expect(remote.approveTool).toHaveBeenCalledWith('call-1', true, { alwaysAllowCategory: true }),
    );
    expect(remote.setPermissionForCategory).not.toHaveBeenCalled();
  });

  it('rejects a suspension response when nothing is suspended', async () => {
    const { session } = await connected();
    await expect(session.respondToToolSuspension({ resumeData: 'yes' })).rejects.toThrow(/No pending/);
  });

  it('reports a suspension answer the Factory took as accepted', async () => {
    const { session, remote } = await connected();
    remote.respondToToolSuspension.mockResolvedValueOnce({ ok: true } as any);
    await expect(session.respondToToolSuspension({ resumeData: 'yes', toolCallId: 'call-1' })).resolves.toEqual({
      accepted: true,
    });
    expect(remote.respondToToolSuspension).toHaveBeenCalledWith('call-1', 'yes');
  });

  it.each(['no_pending_suspension', 'not_pending'])(
    'reports a suspension answer the Factory refused (%s) as not accepted',
    async reason => {
      const { session, remote } = await connected();
      remote.respondToToolSuspension.mockResolvedValueOnce({ ok: false, reason } as any);
      await expect(session.respondToToolSuspension({ resumeData: 'yes', toolCallId: 'call-1' })).resolves.toEqual({
        accepted: false,
        reason: 'no_pending_suspension',
      });
    },
  );

  it('hydrates from the Factory snapshot', async () => {
    const { session } = await connected();
    expect(session.thread.getId()).toBe('thread-1');
    expect(session.mode.get()).toBe('build');
    expect(session.model.get()).toBe('anthropic/claude-opus-4-5');
    expect(session.identity.getResourceId()).toBe('res-1');
  });

  it('reports branching as unavailable instead of an empty branch history', async () => {
    const { session } = await connected();
    const unavailable = /Thread branching is not available when connected to a Factory session/;

    await expect(session.thread.branch({ branchPointMessageId: 'm1' })).rejects.toThrow(unavailable);
    await expect(session.thread.getParent()).rejects.toThrow(unavailable);
    await expect(session.thread.getBranchInfo()).rejects.toThrow(unavailable);
    await expect(session.thread.listBranches({ perPage: false })).rejects.toThrow(unavailable);
  });

  // The route returns a thread newest first unless asked otherwise, while a session's thread
  // reads return it oldest first. A resumed thread rendered from the newest-first list showed
  // its history upside down.
  it('reads a whole thread oldest first and a limited window as the route returns it', async () => {
    const requests: URL[] = [];
    const message = (id: string, minute: number) => ({
      id,
      role: 'user',
      threadId: 'thread-1',
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
      content: { format: 2, parts: [{ type: 'text', text: id }] },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        requests.push(url);
        const messages = url.searchParams.has('limit') ? [message('m2', 2), message('m3', 3)] : [message('m1', 1)];
        return new Response(JSON.stringify({ messages, total: 3, page: 0, perPage: false, hasMore: false }), {
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    try {
      const session = new RemoteSession(address, 'res-1');

      const whole = await session.thread.listMessages({ threadId: 'thread-1' });
      expect(whole.map(m => m.id)).toEqual(['m1']);
      expect(Object.fromEntries(requests[0]!.searchParams)).toEqual({
        perPage: 'false',
        orderBy: JSON.stringify({ field: 'createdAt', direction: 'ASC' }),
      });

      const window = await session.thread.listMessages({ threadId: 'thread-1', limit: 2 });
      expect(window.map(m => m.id)).toEqual(['m2', 'm3']);
      expect(Object.fromEntries(requests[1]!.searchParams)).toEqual({ limit: '2' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('mirrors stream events and forwards them to listeners', async () => {
    const { session, emit } = await connected();
    const listener = vi.fn();
    session.subscribe(listener);

    emit({ type: 'model_changed', modelId: 'openai/gpt-5' });
    emit({ type: 'thread_changed', threadId: 'thread-2' });
    emit({ type: 'state_changed', state: { yolo: true }, changedKeys: ['yolo'] });

    expect(session.model.get()).toBe('openai/gpt-5');
    expect(session.thread.getId()).toBe('thread-2');
    expect(session.state.get()).toMatchObject({ yolo: true });
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('rehydrates wire display state objects into Maps', async () => {
    const { session, emit } = await connected();
    emit({
      type: 'display_state_changed',
      displayState: {
        activeTools: { call1: { name: 'view' } },
        toolInputBuffers: {},
        pendingSuspensions: {},
        pendingApprovals: {},
        activeSubagents: {},
        modifiedFiles: { 'a.ts': { operations: [] } },
        tasks: [],
      },
    });
    const display = session.displayState.get();
    expect(display.activeTools).toBeInstanceOf(Map);
    expect(display.activeTools.get('call1')).toEqual({ name: 'view' });
    expect(display.modifiedFiles.has('a.ts')).toBe(true);
  });

  it('sends signals as messages when idle and follow-ups while running', async () => {
    const { session, remote, emit } = await connected();
    await session.sendSignal({ type: 'user', content: 'hi' } as any).persisted;
    expect(remote.sendMessage).toHaveBeenCalledWith('hi');

    emit({ type: 'agent_start' });
    await session.sendSignal({ type: 'user', content: 'more' } as any).persisted;
    expect(remote.followUp).toHaveBeenCalledWith('more');
  });

  it('maps the Factory echo of a sent user message onto the local id', async () => {
    const { session, emit } = await connected();
    const seen: any[] = [];
    session.subscribe(event => void seen.push(event));
    const signal = session.sendSignal({ type: 'user', content: 'hi' } as any);
    await signal.persisted;

    const echo = {
      id: 'server-1',
      role: 'signal',
      content: { format: 2, parts: [], metadata: { signal: { type: 'user' } } },
    };
    const stateSignal = {
      id: 'state-1',
      role: 'signal',
      content: { format: 2, parts: [], metadata: { signal: { type: 'state' } } },
    };
    emit({ type: 'message_start', message: echo });
    emit({ type: 'message_end', message: echo });
    emit({ type: 'message_start', message: stateSignal });
    emit({ type: 'message_start', message: { id: 'a-1', role: 'assistant', content: {} } });

    expect(seen.map(e => e.message.id)).toEqual([signal.id, signal.id, 'state-1', 'a-1']);
  });

  it('forwards model switches with positional args', async () => {
    const { session, remote } = await connected();
    await session.model.switch('openai/gpt-5', { thinkingLevel: 'high' });
    expect(remote.switchModel).toHaveBeenCalledWith('openai/gpt-5', { thinkingLevel: 'high' });
  });
});

describe('RemoteController', () => {
  function controller(models: unknown[] = []) {
    const remote = {
      listModes: vi.fn(async () => [{ id: 'build', name: 'Build' }]),
      listModels: vi.fn(async () => models),
    };
    return { controller: new RemoteController(address, remote as any), remote };
  }

  it('lists Factory modes after connect', async () => {
    const { controller: c } = controller();
    await c.connect();
    expect(c.listModes()).toEqual([{ id: 'build', name: 'Build' }]);
  });

  it('caches models until invalidated', async () => {
    const { controller: c, remote } = controller([{ id: 'a/b' }]);
    await c.listAvailableModels();
    await c.listAvailableModels();
    expect(remote.listModels).toHaveBeenCalledTimes(1);
    c.invalidateAvailableModelsCache();
    await c.listAvailableModels();
    expect(remote.listModels).toHaveBeenCalledTimes(2);
  });

  it('reports Factory auth status for the current model', async () => {
    const { controller: c } = controller([{ id: 'anthropic/x', hasApiKey: false, apiKeyEnvVar: 'ANTHROPIC_API_KEY' }]);
    expect(await c.getCurrentModelAuthStatus({ model: { get: () => 'anthropic/x' } })).toEqual({
      hasAuth: false,
      apiKeyEnvVar: 'ANTHROPIC_API_KEY',
    });
    expect(await c.getCurrentModelAuthStatus({ model: { get: () => 'unknown/y' } })).toEqual({ hasAuth: true });
  });
});
