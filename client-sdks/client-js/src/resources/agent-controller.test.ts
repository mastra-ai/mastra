import { RequestContext } from '@mastra/core/request-context';
import { describe, expect, beforeEach, it, vi } from 'vitest';

import { MastraClient } from '../client';
import { MastraClientError } from '../types';
import { agentControllerMessageText, isKnownAgentControllerEvent } from './agent-controller';
import type { AgentControllerEvent, KnownAgentControllerEvent } from './agent-controller';

global.fetch = vi.fn();

describe('AgentController Resource', () => {
  let client: MastraClient;
  const clientOptions = { baseUrl: 'http://localhost:4111' };

  const mockJson = (data: any) => {
    const response = new Response(JSON.stringify(data), {
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'Content-Type': 'application/json' }),
    });
    (global.fetch as any).mockResolvedValueOnce(response);
  };

  const mockSse = (frames: string[]) => {
    const body = new ReadableStream({
      start(controller) {
        for (const frame of frames) controller.enqueue(new TextEncoder().encode(frame));
        controller.close();
      },
    });
    (global.fetch as any).mockResolvedValueOnce(
      new Response(body, { status: 200, headers: new Headers({ 'Content-Type': 'text/event-stream' }) }),
    );
  };

  const sseResponse = (frames: string[]) =>
    new Response(
      new ReadableStream({
        start(controller) {
          for (const frame of frames) controller.enqueue(new TextEncoder().encode(frame));
          controller.close();
        },
      }),
      { status: 200, headers: new Headers({ 'Content-Type': 'text/event-stream' }) },
    );

  const lastCall = () => (global.fetch as any).mock.calls.at(-1) as [string, RequestInit];

  beforeEach(() => {
    vi.clearAllMocks();
    client = new MastraClient(clientOptions);
  });

  it('lists agent controllers via the canonical route', async () => {
    mockJson({ agentControllers: [{ id: 'code' }, { id: 'docs' }] });
    const controllers = await client.listAgentControllers();
    expect(controllers).toEqual([{ id: 'code' }, { id: 'docs' }]);
    const [url] = lastCall();
    expect(url).toBe('http://localhost:4111/api/agent-controller');
  });

  it('creates (or resumes) a session via the canonical agent-controller route', async () => {
    mockJson({ controllerId: 'code', sessionId: 'user-1', resourceId: 'user-1', threadId: 't-123' });
    const res = await client.getAgentController('code').session('user-1').create();
    expect(res).toEqual({ controllerId: 'code', sessionId: 'user-1', resourceId: 'user-1', threadId: 't-123' });
    const [url, init] = lastCall();
    expect(url).toBe('http://localhost:4111/api/agent-controller/code/sessions');
    expect(init.method).toBe('POST');
    // Without a resourceId the server resumes the session on the resource it already has.
    expect(JSON.parse(init.body as string)).toEqual({ sessionId: 'user-1' });
  });

  it('creates a session on a shared resource and binds an exact thread', async () => {
    mockJson({ controllerId: 'code', sessionId: 'run-1', resourceId: 'factory-1', threadId: 'run-1' });
    await client.getAgentController('code').session('run-1').create({ resourceId: 'factory-1', threadId: 'run-1' });
    const [, init] = lastCall();
    expect(JSON.parse(init.body as string)).toEqual({
      resourceId: 'factory-1',
      sessionId: 'run-1',
      threadId: 'run-1',
    });
  });

  it('addresses every session request by sessionId, with no query params', async () => {
    const session = client.getAgentController('code').session('run-1');
    mockJson({ ok: true });
    await session.abort();
    expect(lastCall()[0]).toBe('http://localhost:4111/api/agent-controller/code/sessions/run-1/abort');
    mockJson({ controllerId: 'code', sessionId: 'run-1', resourceId: 'factory-1', modeId: 'build', modelId: 'm' });
    await session.state();
    expect(lastCall()[0]).toBe('http://localhost:4111/api/agent-controller/code/sessions/run-1');
    for (const [url] of (global.fetch as any).mock.calls) expect(new URL(url).search).toBe('');
  });

  it('sends a message to the resource-scoped session', async () => {
    mockJson({ ok: true });
    await client.getAgentController('code').session('user-1').sendMessage('hello');
    const [url, init] = lastCall();
    expect(url).toBe('http://localhost:4111/api/agent-controller/code/sessions/user-1/messages');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ message: 'hello' });
  });

  it('sends a message with file attachments', async () => {
    mockJson({ ok: true });
    const files = [{ data: 'aGVsbG8=', mediaType: 'image/png', filename: 'shot.png' }];
    await client.getAgentController('code').session('user-1').sendMessage({ content: 'see attached', files });
    const [url, init] = lastCall();
    expect(url).toBe('http://localhost:4111/api/agent-controller/code/sessions/user-1/messages');
    expect(JSON.parse(init.body as string)).toEqual({ message: 'see attached', files });
  });

  it('steers and follows up with file attachments', async () => {
    const session = client.getAgentController('code').session('user-1');
    const files = [{ data: 'aGVsbG8=', mediaType: 'image/png', filename: 'shot.png' }];

    mockJson({ ok: true });
    await session.steer({ content: 'look at this instead', files });
    let [url, init] = lastCall();
    expect(url).toBe('http://localhost:4111/api/agent-controller/code/sessions/user-1/steer');
    expect(JSON.parse(init.body as string)).toEqual({ message: 'look at this instead', files });

    mockJson({ ok: true });
    await session.followUp({ content: 'also this', files });
    [url, init] = lastCall();
    expect(url).toBe('http://localhost:4111/api/agent-controller/code/sessions/user-1/follow-up');
    expect(JSON.parse(init.body as string)).toEqual({ message: 'also this', files });
  });

  it('omits empty file lists from steer and follow-up bodies', async () => {
    const session = client.getAgentController('code').session('user-1');

    mockJson({ ok: true });
    await session.steer({ content: 'focus', files: [] });
    expect(JSON.parse(lastCall()[1].body as string)).toEqual({ message: 'focus' });

    mockJson({ ok: true });
    await session.followUp({ content: 'later', files: [] });
    expect(JSON.parse(lastCall()[1].body as string)).toEqual({ message: 'later' });
  });

  it('sends requestContext in the body for run-triggering methods', async () => {
    const session = client.getAgentController('code').session('user-1');
    const requestContext = { userId: 'u-42', tier: 'pro' };

    mockJson({ ok: true });
    await session.sendMessage('hello', { requestContext });
    expect(JSON.parse(lastCall()[1].body as string)).toEqual({ message: 'hello', requestContext });

    mockJson({ ok: true });
    await session.steer('focus', { requestContext });
    expect(JSON.parse(lastCall()[1].body as string)).toEqual({ message: 'focus', requestContext });

    mockJson({ ok: true });
    await session.followUp('later', { requestContext });
    expect(JSON.parse(lastCall()[1].body as string)).toEqual({ message: 'later', requestContext });

    mockJson({ ok: true });
    await session.approveTool('call-7', true, { requestContext });
    expect(JSON.parse(lastCall()[1].body as string)).toEqual({ toolCallId: 'call-7', approved: true, requestContext });

    mockJson({ ok: true });
    await session.respondToToolSuspension('call-9', 'answer', { requestContext });
    expect(JSON.parse(lastCall()[1].body as string)).toEqual({
      toolCallId: 'call-9',
      resumeData: 'answer',
      requestContext,
    });
  });

  it.each([
    ['an object a resume schema describes', { size: 'L', quantity: 2 }],
    ['a number', 3],
    ['null', null],
  ])('resumes a suspended tool with %s, sent as is', async (_name, resumeData) => {
    const session = client.getAgentController('code').session('user-1');
    mockJson({ ok: true });
    await session.respondToToolSuspension('call-9', resumeData);
    expect(JSON.parse(lastCall()[1].body as string)).toEqual({ toolCallId: 'call-9', resumeData });
  });

  it('serializes a RequestContext instance passed to sendMessage', async () => {
    const requestContext = new RequestContext();
    requestContext.set('userId', 'u-42');
    mockJson({ ok: true });
    await client.getAgentController('code').session('user-1').sendMessage('hello', { requestContext });
    expect(JSON.parse(lastCall()[1].body as string)).toEqual({ message: 'hello', requestContext: { userId: 'u-42' } });
  });

  it('aborts the in-flight run', async () => {
    mockJson({ ok: true });
    await client.getAgentController('code').session('user-1').abort();
    const [url, init] = lastCall();
    expect(url).toBe('http://localhost:4111/api/agent-controller/code/sessions/user-1/abort');
    expect(init.method).toBe('POST');
  });

  it('approves a pending tool call', async () => {
    mockJson({ ok: true });
    await client.getAgentController('code').session('user-1').approveTool('call-7', true);
    const [url, init] = lastCall();
    expect(url).toBe('http://localhost:4111/api/agent-controller/code/sessions/user-1/tool-approval');
    expect(JSON.parse(init.body as string)).toEqual({ toolCallId: 'call-7', approved: true });
  });

  it.each(['approveTool', 'respondToToolSuspension'] as const)(
    'does not replay %s after a server error',
    async method => {
      (global.fetch as any).mockResolvedValue(new Response('boom', { status: 500 }));
      const session = client.getAgentController('code').session('user-1');
      const call =
        method === 'approveTool'
          ? session.approveTool('call-7', true)
          : session.respondToToolSuspension('call-7', 'yes');
      await expect(call).rejects.toThrow();
      expect(global.fetch).toHaveBeenCalledTimes(1);
    },
  );

  it('responds to a suspended tool (ask_user)', async () => {
    mockJson({ ok: true });
    await client.getAgentController('code').session('user-1').respondToToolSuspension('call-9', 'my answer');
    const [url, init] = lastCall();
    expect(url).toBe('http://localhost:4111/api/agent-controller/code/sessions/user-1/tool-suspension');
    expect(JSON.parse(init.body as string)).toEqual({ toolCallId: 'call-9', resumeData: 'my answer' });
  });

  it('responds to a submit_plan suspension', async () => {
    mockJson({ ok: true });
    await client
      .getAgentController('code')
      .session('user-1')
      .respondToToolSuspension('call-plan', { action: 'approved' });
    const [, init] = lastCall();
    expect(JSON.parse(init.body as string)).toEqual({ toolCallId: 'call-plan', resumeData: { action: 'approved' } });
  });

  it('steers the in-flight run', async () => {
    mockJson({ ok: true });
    await client.getAgentController('code').session('user-1').steer('focus on tests');
    const [url, init] = lastCall();
    expect(url).toBe('http://localhost:4111/api/agent-controller/code/sessions/user-1/steer');
    expect(JSON.parse(init.body as string)).toEqual({ message: 'focus on tests' });
  });

  it('reads session state', async () => {
    mockJson({ controllerId: 'code', resourceId: 'user-1', threadId: 't-1', modeId: 'build', modelId: 'm' });
    const state = await client.getAgentController('code').session('user-1').state();
    expect(state).toEqual({
      controllerId: 'code',
      resourceId: 'user-1',
      threadId: 't-1',
      modeId: 'build',
      modelId: 'm',
    });
    const [url] = lastCall();
    expect(url).toBe('http://localhost:4111/api/agent-controller/code/sessions/user-1');
  });

  it('requests session state for a specific thread', async () => {
    mockJson({ controllerId: 'code', resourceId: 'user-1', threadId: 't/1', modeId: 'build', modelId: 'm' });

    await client.getAgentController('code').session('user-1').state({ threadId: 't/1' });

    const [url] = lastCall();
    expect(url).toBe('http://localhost:4111/api/agent-controller/code/sessions/user-1?threadId=t%2F1');
  });

  it('switches mode and model', async () => {
    mockJson({ ok: true });
    await client.getAgentController('code').session('user-1').switchMode('plan');
    let [url, init] = lastCall();
    expect(url).toBe('http://localhost:4111/api/agent-controller/code/sessions/user-1/mode');
    expect(JSON.parse(init.body as string)).toEqual({ modeId: 'plan' });

    mockJson({ ok: true });
    await client.getAgentController('code').session('user-1').switchModel('openai/gpt-4o');
    [url, init] = lastCall();
    expect(url).toBe('http://localhost:4111/api/agent-controller/code/sessions/user-1/model');
    expect(JSON.parse(init.body as string)).toEqual({ modelId: 'openai/gpt-4o' });
  });

  it('switches a model and thinking level in one request', async () => {
    mockJson({ ok: true });
    await client.getAgentController('code').session('user-1').switchModel('openai/gpt-5.5', { thinkingLevel: 'off' });
    const [url, init] = lastCall();
    expect(url).toBe('http://localhost:4111/api/agent-controller/code/sessions/user-1/model');
    expect(JSON.parse(init.body as string)).toEqual({ modelId: 'openai/gpt-5.5', thinkingLevel: 'off' });
  });

  it('lists modes and threads, and switches thread', async () => {
    mockJson({
      modes: [
        { id: 'build', name: 'Build' },
        { id: 'plan', name: 'Plan' },
      ],
    });
    const modes = await client.getAgentController('code').listModes();
    expect(modes).toEqual([
      { id: 'build', name: 'Build' },
      { id: 'plan', name: 'Plan' },
    ]);
    expect(lastCall()[0]).toBe('http://localhost:4111/api/agent-controller/code/modes');

    mockJson({ threads: [{ id: 't-1', title: 'One' }] });
    const threads = await client.getAgentController('code').session('user-1').listThreads();
    expect(threads).toEqual([{ id: 't-1', title: 'One' }]);
    expect(lastCall()[0]).toBe('http://localhost:4111/api/agent-controller/code/sessions/user-1/threads');

    // `tags` is JSON-encoded into the query string so worktrees sharing a
    // resourceId can scope the listing to their own threads.
    mockJson({ threads: [{ id: 't-1', title: 'One', tags: { projectPath: '/repo/wt-a' } }] });
    const scoped = await client
      .getAgentController('code')
      .session('user-1')
      .listThreads({ tags: { projectPath: '/repo/wt-a' } });
    expect(scoped).toEqual([{ id: 't-1', title: 'One', tags: { projectPath: '/repo/wt-a' } }]);
    const scopedUrl = new URL(lastCall()[0] as string);
    expect(scopedUrl.searchParams.get('tags')).toBe(JSON.stringify({ projectPath: '/repo/wt-a' }));

    mockJson({ ok: true });
    await client.getAgentController('code').session('user-1').switchThread('t-1');
    const [url, init] = lastCall();
    expect(url).toBe('http://localhost:4111/api/agent-controller/code/sessions/user-1/thread');
    expect(JSON.parse(init.body as string)).toEqual({ threadId: 't-1' });
  });

  it('lists active runs controller-wide', async () => {
    mockJson({ runs: [{ runId: 'run-1', resourceId: 'user-1', threadId: 't-1' }] });
    const runs = await client.getAgentController('code').listActiveRuns();
    expect(runs).toEqual([{ runId: 'run-1', resourceId: 'user-1', threadId: 't-1' }]);
    expect(lastCall()[0]).toBe('http://localhost:4111/api/agent-controller/code/active-runs');
  });

  it('hydrates message timestamps returned by listMessages without mutating the source payload', async () => {
    const sourceMessages = [
      {
        id: 'm1',
        role: 'user',
        content: { format: 2, parts: [{ type: 'text', text: 'hello' }] },
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'm2',
        role: 'assistant',
        content: { format: 2, parts: [{ type: 'text', text: 'hi' }] },
        createdAt: '2026-01-01T00:00:01.000Z',
      },
    ];
    mockJson({ messages: sourceMessages });

    const messages = await client.getAgentController('code').session('user-1').listMessages('t-1');

    expect(messages.map(message => message.createdAt)).toEqual([
      new Date('2026-01-01T00:00:00.000Z'),
      new Date('2026-01-01T00:00:01.000Z'),
    ]);
    expect(messages.map(agentControllerMessageText)).toEqual(['hello', 'hi']);
    expect(sourceMessages.map(message => message.createdAt)).toEqual([
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:01.000Z',
    ]);
    expect(lastCall()[0]).toBe(
      'http://localhost:4111/api/agent-controller/code/sessions/user-1/threads/t-1/messages?perPage=false',
    );
  });

  it('lists paginated messages and preserves the legacy numeric limit overload', async () => {
    const session = client.getAgentController('code').session('user-1');
    const sourceMessage = {
      id: 'm1',
      role: 'user',
      content: { format: 2, parts: [{ type: 'text', text: 'hello' }] },
      createdAt: '2026-01-01T00:00:00.000Z',
    };

    mockJson({ messages: [sourceMessage], total: 5, page: 1, perPage: 2, hasMore: true });
    const page = await session.listMessages('t-1', {
      page: 1,
      perPage: 2,
      orderBy: { field: 'createdAt', direction: 'DESC' },
      filter: { metadata: { category: 'support' } },
      include: [{ id: 'm1', withPreviousMessages: 1 }],
    });

    expect(page).toMatchObject({ total: 5, page: 1, perPage: 2, hasMore: true });
    expect(page.messages[0]?.createdAt).toEqual(new Date('2026-01-01T00:00:00.000Z'));
    const paginatedUrl = new URL(lastCall()[0] as string);
    expect(paginatedUrl.searchParams.get('page')).toBe('1');
    expect(paginatedUrl.searchParams.get('limit')).toBeNull();
    expect(paginatedUrl.searchParams.get('perPage')).toBe('2');
    expect(paginatedUrl.searchParams.get('orderBy')).toBe(JSON.stringify({ field: 'createdAt', direction: 'DESC' }));
    expect(paginatedUrl.searchParams.get('filter')).toBe(JSON.stringify({ metadata: { category: 'support' } }));
    expect(paginatedUrl.searchParams.get('include')).toBe(JSON.stringify([{ id: 'm1', withPreviousMessages: 1 }]));

    mockJson({ messages: [sourceMessage], total: 1, page: 0, perPage: 1, hasMore: false });
    const legacyPaged = await session.listMessages('t-1', { limit: 1, page: 0 });
    expect(legacyPaged).toMatchObject({ total: 1, page: 0, perPage: 1, hasMore: false });
    expect(lastCall()[0]).toBe(
      'http://localhost:4111/api/agent-controller/code/sessions/user-1/threads/t-1/messages?limit=1&page=0',
    );

    await expect(
      session.listMessages('t-1', { limit: 1, orderBy: { field: 'createdAt', direction: 'DESC' } } as any),
    ).rejects.toThrow('limit can only be combined with page');

    mockJson({ messages: [sourceMessage], total: 1, page: 0, perPage: 1, hasMore: false });
    const messages = await session.listMessages('t-1', 1);
    expect(messages).toHaveLength(1);
    expect(lastCall()[0]).toBe(
      'http://localhost:4111/api/agent-controller/code/sessions/user-1/threads/t-1/messages?limit=1',
    );
  });

  it('recognizes thread owner changes as typed controller events', () => {
    const event: AgentControllerEvent = {
      type: 'thread_owner_changed',
      threadId: 'thread-1',
      fromOwnerId: 'owner-a',
      toOwnerId: 'owner-b',
    };

    expect(isKnownAgentControllerEvent(event)).toBe(true);
    if (!isKnownAgentControllerEvent(event) || event.type !== 'thread_owner_changed') {
      throw new Error('missing thread_owner_changed');
    }
    expect(event).toEqual({
      type: 'thread_owner_changed',
      threadId: 'thread-1',
      fromOwnerId: 'owner-a',
      toOwnerId: 'owner-b',
    });
  });

  it.each([undefined, false, true])('combines displayState=false with withRunStatus=%s', async withRunStatus => {
    mockSse([]);
    const sub = await client
      .getAgentController('code')
      .session('user-1')
      .subscribe({
        displayState: false,
        withRunStatus,
        onEvent: () => {},
      });
    expect(lastCall()[0]).toBe(
      `http://localhost:4111/api/agent-controller/code/sessions/user-1/stream?displayState=false${withRunStatus ? '&withRunStatus=true' : ''}`,
    );
    sub.unsubscribe();
  });

  it('hydrates message-start timestamps while preserving compact SSE lifecycle payloads', async () => {
    const createdAt = '2026-01-01T00:00:00.000Z';
    const message = {
      id: 'm1',
      role: 'assistant',
      content: { format: 2, parts: [{ type: 'text', text: '' }] },
      createdAt,
    };
    const events = [
      { type: 'agent_start' },
      { type: 'message_start', message },
      { type: 'message_update', id: message.id, event: { type: 'text-delta', delta: 'hi' } },
      { type: 'message_end', id: message.id },
    ];
    mockSse([
      `data: ${JSON.stringify(events[0])}\n\n`,
      `: heartbeat\n\n`,
      ...events.slice(1).map(event => `data: ${JSON.stringify(event)}\n\n`),
    ]);

    const received: KnownAgentControllerEvent[] = [];
    const sub = await client
      .getAgentController('code')
      .session('user-1')
      .subscribe({
        onEvent: e => {
          if (isKnownAgentControllerEvent(e)) received.push(e);
        },
      });

    // Allow the async pump to drain the (already-closed) stream.
    await new Promise(r => setTimeout(r, 10));
    sub.unsubscribe();

    const [url] = lastCall();
    expect(url).toBe('http://localhost:4111/api/agent-controller/code/sessions/user-1/stream');
    expect(received.map(e => e.type)).toEqual(['agent_start', 'message_start', 'message_update', 'message_end']);
    const [, messageStart, messageUpdate, messageEnd] = received;
    expect(messageStart).toMatchObject({ type: 'message_start', message: { id: 'm1' } });
    if (messageStart?.type !== 'message_start') throw new Error('missing message_start');
    expect(messageStart.message.createdAt).toBeInstanceOf(Date);
    expect(messageStart.message.createdAt.toISOString()).toBe(createdAt);
    expect(agentControllerMessageText(messageStart.message)).toBe('');
    expect(messageUpdate).toEqual({ type: 'message_update', id: 'm1', event: { type: 'text-delta', delta: 'hi' } });
    expect(messageEnd).toEqual({ type: 'message_end', id: 'm1' });
  });

  it('hydrates thread timestamps from SSE events', async () => {
    const createdAt = '2026-01-01T00:00:00.000Z';
    const updatedAt = '2026-01-02T03:04:05.000Z';
    const threadCreated = {
      type: 'thread_created',
      thread: { id: 't1', resourceId: 'user-1', title: 'New thread', createdAt, updatedAt },
    };
    mockSse([`data: ${JSON.stringify(threadCreated)}\n\n`]);

    const received: KnownAgentControllerEvent[] = [];
    const sub = await client
      .getAgentController('code')
      .session('user-1')
      .subscribe({
        onEvent: e => {
          if (isKnownAgentControllerEvent(e)) received.push(e);
        },
      });

    // Allow the async pump to drain the (already-closed) stream.
    await new Promise(r => setTimeout(r, 10));
    sub.unsubscribe();

    expect(received.map(e => e.type)).toEqual(['thread_created']);
    for (const event of received) {
      if (event.type !== 'thread_created') continue;
      expect(event.thread.createdAt).toBeInstanceOf(Date);
      expect(event.thread.createdAt.toISOString()).toBe(createdAt);
      expect(event.thread.updatedAt.toISOString()).toBe(updatedAt);
    }
  });

  it('handles a frame split across stream chunks', async () => {
    const event = { type: 'agent_end', reason: 'complete' };
    const serialized = `data: ${JSON.stringify(event)}\n\n`;
    const mid = Math.floor(serialized.length / 2);
    mockSse([serialized.slice(0, mid), serialized.slice(mid)]);

    const received: AgentControllerEvent[] = [];
    const sub = await client
      .getAgentController('code')
      .session('user-1')
      .subscribe({
        onEvent: e => received.push(e),
      });
    await new Promise(r => setTimeout(r, 10));
    sub.unsubscribe();

    expect(received).toEqual([event]);
  });

  it('parses CRLF-delimited SSE frames', async () => {
    const event = { type: 'agent_start' };
    mockSse([`data: ${JSON.stringify(event)}\r\n\r\n`]);

    const received: AgentControllerEvent[] = [];
    const sub = await client
      .getAgentController('code')
      .session('user-1')
      .subscribe({
        onEvent: e => received.push(e),
      });

    await new Promise(r => setTimeout(r, 10));
    sub.unsubscribe();

    expect(received).toEqual([event]);
  });

  it('calls onError when the stream ends without reconnect enabled', async () => {
    mockSse([`data: ${JSON.stringify({ type: 'agent_start' })}\n\n`]);

    const onError = vi.fn();
    const sub = await client
      .getAgentController('code')
      .session('user-1')
      .subscribe({
        onEvent: () => {},
        onError,
      });

    await new Promise(r => setTimeout(r, 10));
    sub.unsubscribe();

    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]![0] as Error).message).toBe('Agent controller session stream ended unexpectedly');
    expect((global.fetch as any).mock.calls).toHaveLength(1);
  });

  it('reconnects when the stream ends cleanly and reconnect is enabled', async () => {
    const firstEvent = { type: 'agent_start' };
    const secondEvent = { type: 'agent_end', reason: 'complete' };
    (global.fetch as any)
      .mockResolvedValueOnce(sseResponse([`data: ${JSON.stringify(firstEvent)}\n\n`]))
      .mockResolvedValueOnce(sseResponse([`data: ${JSON.stringify(secondEvent)}\n\n`]));

    const received: AgentControllerEvent[] = [];
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 2000);
      void client
        .getAgentController('code')
        .session('user-1')
        .subscribe({
          onEvent: event => {
            received.push(event);
            if (received.length === 2) {
              clearTimeout(timer);
              resolve();
            }
          },
          onError: error => {
            clearTimeout(timer);
            reject(error);
          },
          reconnect: { maxRetries: 1, delayMs: 0 },
        })
        .then(sub => {
          void done.then(() => sub.unsubscribe());
        });
    });

    await done;

    expect((global.fetch as any).mock.calls).toHaveLength(2);
    expect(received).toEqual([firstEvent, secondEvent]);
  });

  it('retries failed resubscribe requests within the reconnect limit', async () => {
    const firstEvent = { type: 'agent_start' };
    const secondEvent = { type: 'agent_end', reason: 'complete' };
    (global.fetch as any)
      .mockResolvedValueOnce(sseResponse([`data: ${JSON.stringify(firstEvent)}\n\n`]))
      .mockRejectedValueOnce(new Error('temporary reconnect failure'))
      .mockResolvedValueOnce(sseResponse([`data: ${JSON.stringify(secondEvent)}\n\n`]));

    const received: AgentControllerEvent[] = [];
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 2000);
      void client
        .getAgentController('code')
        .session('user-1')
        .subscribe({
          onEvent: event => {
            received.push(event);
            if (received.length === 2) {
              clearTimeout(timer);
              resolve();
            }
          },
          onError: error => {
            clearTimeout(timer);
            reject(error);
          },
          reconnect: { maxRetries: 2, delayMs: 0 },
        })
        .then(sub => {
          void done.then(() => sub.unsubscribe());
        });
    });

    await done;

    expect((global.fetch as any).mock.calls).toHaveLength(3);
    expect(received).toEqual([firstEvent, secondEvent]);
  });

  it.each([401, 403])('stops reconnecting and reports the original %s error', async status => {
    const firstEvent = { type: 'agent_start' };
    (global.fetch as any)
      .mockResolvedValueOnce(sseResponse([`data: ${JSON.stringify(firstEvent)}\n\n`]))
      .mockResolvedValue(new Response(JSON.stringify({ error: 'denied' }), { status, statusText: 'Denied' }));

    const onError = vi.fn();
    const reported = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 2000);
      onError.mockImplementation(error => {
        clearTimeout(timer);
        resolve(error);
      });
    });

    const sub = await client
      .getAgentController('code')
      .session('user-1')
      .subscribe({ onEvent: () => {}, onError, reconnect: { maxRetries: Infinity, delayMs: 0 } });

    const error = await reported;
    await new Promise(r => setTimeout(r, 20));
    sub.unsubscribe();

    expect(error).toBeInstanceOf(MastraClientError);
    expect((error as MastraClientError).status).toBe(status);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((global.fetch as any).mock.calls).toHaveLength(2);
  });

  it.each([408, 429])('keeps reconnecting after a %s resubscribe response', async status => {
    const firstEvent = { type: 'agent_start' };
    const secondEvent = { type: 'agent_end' };
    const openStream = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(secondEvent)}\n\n`));
        },
      }),
      { status: 200, headers: new Headers({ 'Content-Type': 'text/event-stream' }) },
    );
    (global.fetch as any)
      .mockResolvedValueOnce(sseResponse([`data: ${JSON.stringify(firstEvent)}\n\n`]))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'retry later' }), { status, statusText: 'Retry later' }),
      )
      .mockResolvedValueOnce(openStream);

    const onError = vi.fn();
    const events: unknown[] = [];
    const received = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 2000);
      const sub = client
        .getAgentController('code')
        .session('user-1')
        .subscribe({
          onEvent: event => {
            events.push(event);
            if (events.length === 2) {
              clearTimeout(timer);
              void sub.then(s => s.unsubscribe());
              resolve();
            }
          },
          onError,
          reconnect: { maxRetries: 5, delayMs: 0 },
        });
    });

    await received;

    expect(events).toEqual([firstEvent, secondEvent]);
    expect(onError).not.toHaveBeenCalled();
    expect((global.fetch as any).mock.calls).toHaveLength(3);
  });

  it('does not reconnect after unsubscribe', async () => {
    const firstEvent = { type: 'agent_start' };
    (global.fetch as any).mockResolvedValueOnce(sseResponse([`data: ${JSON.stringify(firstEvent)}\n\n`]));

    const sub = await client
      .getAgentController('code')
      .session('user-1')
      .subscribe({
        onEvent: () => {},
        reconnect: { maxRetries: 5, delayMs: 100 },
      });

    await new Promise(r => setTimeout(r, 10));
    sub.unsubscribe();
    await new Promise(r => setTimeout(r, 250));

    expect((global.fetch as any).mock.calls).toHaveLength(1);
  });

  it('calls onError with the stream read failure when reconnect is exhausted', async () => {
    const readError = new Error('stream read failed');
    (global.fetch as any).mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          pull() {
            throw readError;
          },
        }),
        { status: 200, headers: new Headers({ 'Content-Type': 'text/event-stream' }) },
      ),
    );

    const onError = vi.fn();
    const sub = await client
      .getAgentController('code')
      .session('user-1')
      .subscribe({
        onEvent: () => {},
        onError,
        reconnect: { maxRetries: 0, delayMs: 0 },
      });

    await new Promise(r => setTimeout(r, 50));
    sub.unsubscribe();

    expect(onError).toHaveBeenCalledWith(readError);
    expect((global.fetch as any).mock.calls).toHaveLength(1);
  });

  it('does not reconnect when the onEvent callback throws', async () => {
    mockSse([`data: ${JSON.stringify({ type: 'agent_start' })}\n\n`]);

    const callbackError = new Error('boom from onEvent');
    const onError = vi.fn();
    const sub = await client
      .getAgentController('code')
      .session('user-1')
      .subscribe({
        onEvent: () => {
          throw callbackError;
        },
        onError,
        reconnect: { maxRetries: 5, delayMs: 0 },
      });

    await new Promise(r => setTimeout(r, 10));
    sub.unsubscribe();

    expect(onError).toHaveBeenCalledWith(callbackError);
    expect((global.fetch as any).mock.calls).toHaveLength(1);
  });

  // A stream that emits frames but never closes, so tests can control when the
  // subscription ends via unsubscribe instead of racing a clean close.
  const openSseResponse = (frames: string[]) =>
    new Response(
      new ReadableStream({
        start(controller) {
          for (const frame of frames) controller.enqueue(new TextEncoder().encode(frame));
        },
      }),
      { status: 200, headers: new Headers({ 'Content-Type': 'text/event-stream' }) },
    );

  // request() has its own internal retry loop; disable it so these specs
  // observe subscribe()'s connection policy directly.
  const noRetryClient = () => new MastraClient({ baseUrl: 'http://localhost:4111', retries: 0 });

  it('rejects subscribe when the initial connection fails without reconnect', async () => {
    (global.fetch as any).mockRejectedValue(new Error('connect refused'));

    await expect(
      noRetryClient()
        .getAgentController('code')
        .session('user-1')
        .subscribe({ onEvent: () => {} }),
    ).rejects.toThrow('connect refused');

    expect((global.fetch as any).mock.calls).toHaveLength(1);
  });

  it('rejects subscribe on initial connection failure even with reconnect enabled', async () => {
    (global.fetch as any).mockRejectedValue(new Error('still down'));

    await expect(
      noRetryClient()
        .getAgentController('code')
        .session('user-1')
        .subscribe({
          onEvent: () => {},
          reconnect: true,
        }),
    ).rejects.toThrow('still down');

    // Reconnect governs only re-establishment after an established stream
    // drops — a rejected subscribe leaves no retry loop running.
    expect((global.fetch as any).mock.calls).toHaveLength(1);
    await new Promise(r => setTimeout(r, 30));
    expect((global.fetch as any).mock.calls).toHaveLength(1);
  });

  it('calls onReconnect when the stream is re-established, but not on first connect', async () => {
    const firstEvent = { type: 'agent_start' };
    const secondEvent = { type: 'agent_end', reason: 'complete' };
    (global.fetch as any)
      .mockResolvedValueOnce(sseResponse([`data: ${JSON.stringify(firstEvent)}\n\n`]))
      .mockResolvedValueOnce(openSseResponse([`data: ${JSON.stringify(secondEvent)}\n\n`]));

    const order: string[] = [];
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 2000);
      void noRetryClient()
        .getAgentController('code')
        .session('user-1')
        .subscribe({
          onEvent: event => {
            order.push(`event:${event.type}`);
            if (event.type === 'agent_end') {
              clearTimeout(timer);
              resolve();
            }
          },
          onReconnect: () => order.push('reconnect'),
          onError: error => {
            clearTimeout(timer);
            reject(error);
          },
          reconnect: { maxRetries: 1, delayMs: 0 },
        })
        .then(sub => {
          void done.then(() => sub.unsubscribe());
        });
    });

    await done;

    expect(order).toEqual(['event:agent_start', 'reconnect', 'event:agent_end']);
  });

  it('backs off exponentially between reconnect attempts', async () => {
    (global.fetch as any)
      .mockResolvedValueOnce(sseResponse([`data: ${JSON.stringify({ type: 'agent_start' })}\n\n`]))
      .mockRejectedValue(new Error('still down'));

    const onError = vi.fn();
    const sub = await noRetryClient()
      .getAgentController('code')
      .session('user-1')
      .subscribe({
        onEvent: () => {},
        onError,
        reconnect: { maxRetries: 2, delayMs: 100 },
      });

    // First retry waits ~100ms, second ~200ms (100 * 2^1).
    await new Promise(r => setTimeout(r, 50));
    expect((global.fetch as any).mock.calls).toHaveLength(1);

    await new Promise(r => setTimeout(r, 150));
    expect((global.fetch as any).mock.calls).toHaveLength(2);
    expect(onError).not.toHaveBeenCalled();

    await new Promise(r => setTimeout(r, 300));
    expect((global.fetch as any).mock.calls).toHaveLength(3);
    expect(onError).toHaveBeenCalledTimes(1);

    sub.unsubscribe();
  });

  it('normalizes invalid reconnect options instead of hot-looping', async () => {
    (global.fetch as any)
      .mockResolvedValueOnce(sseResponse([`data: ${JSON.stringify({ type: 'agent_start' })}\n\n`]))
      .mockRejectedValue(new Error('still down'));

    const onError = vi.fn();
    const sub = await noRetryClient()
      .getAgentController('code')
      .session('user-1')
      .subscribe({
        onEvent: () => {},
        onError,
        // NaN delays would fire zero-delay timers; NaN maxRetries would never
        // exhaust (`n >= NaN` is false). Both must fall back to defaults.
        reconnect: { maxRetries: NaN, delayMs: NaN, maxDelayMs: -1 },
      });

    // Default delayMs is 1000 — nothing should have retried this fast.
    await new Promise(r => setTimeout(r, 50));
    expect((global.fetch as any).mock.calls).toHaveLength(1);
    expect(onError).not.toHaveBeenCalled();

    sub.unsubscribe();
  });

  it('does not treat a throwing onError callback as an unhandled rejection or transport error', async () => {
    mockSse([`data: ${JSON.stringify({ type: 'agent_start' })}\n\n`]);

    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const sub = await client
        .getAgentController('code')
        .session('user-1')
        .subscribe({
          onEvent: () => {},
          onError: () => {
            throw new Error('consumer onError blew up');
          },
        });

      await new Promise(r => setTimeout(r, 20));
      sub.unsubscribe();

      // Terminal onError threw inside the detached loop — must be swallowed,
      // not surfaced as an unhandled rejection, and must not trigger a retry.
      expect(unhandled).not.toHaveBeenCalled();
      expect((global.fetch as any).mock.calls).toHaveLength(1);
    } finally {
      process.removeListener('unhandledRejection', unhandled);
    }
  });

  // A controllable stream: the test decides when frames arrive and when the
  // body closes, so it can drive events precisely around unsubscribe().
  const controlledSseResponse = () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let cancelled = false;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
        cancel() {
          cancelled = true;
        },
      }),
      { status: 200, headers: new Headers({ 'Content-Type': 'text/event-stream' }) },
    );
    const enqueue = (frame: string) => controller.enqueue(new TextEncoder().encode(frame));
    const close = () => controller.close();
    return { response, enqueue, close, wasCancelled: () => cancelled };
  };

  it('does not deliver events read after unsubscribe', async () => {
    const { response, enqueue } = controlledSseResponse();
    (global.fetch as any).mockResolvedValueOnce(response);

    const received: AgentControllerEvent[] = [];
    const sub = await client
      .getAgentController('probe')
      .session('user-1')
      .subscribe({
        onEvent: event => received.push(event),
        reconnect: true,
      });

    // Frame resolves the pending reader.read(); unsubscribe() lands in the same
    // tick before the pump dispatches it.
    enqueue(`data: ${JSON.stringify({ type: 'agent_start' })}\n\n`);
    sub.unsubscribe();
    await new Promise(r => setTimeout(r, 0));

    expect(received).toEqual([]);
  });

  it('stops delivering buffered frames when onEvent unsubscribes mid-chunk', async () => {
    const { response, enqueue } = controlledSseResponse();
    (global.fetch as any).mockResolvedValueOnce(response);

    const received: AgentControllerEvent[] = [];
    let sub: { unsubscribe: () => void } | undefined;
    sub = await client
      .getAgentController('probe')
      .session('user-1')
      .subscribe({
        onEvent: event => {
          received.push(event);
          sub?.unsubscribe();
        },
      });

    // Two frames in a single chunk: the first handler unsubscribes, so the
    // second must not be delivered.
    enqueue(
      `data: ${JSON.stringify({ type: 'agent_start' })}\n\n` +
        `data: ${JSON.stringify({ type: 'agent_end', reason: 'complete' })}\n\n`,
    );
    await new Promise(r => setTimeout(r, 10));

    expect(received).toEqual([{ type: 'agent_start' }]);
  });

  it('cancels the reconnect response body when onReconnect unsubscribes', async () => {
    const first = controlledSseResponse();
    const second = controlledSseResponse();
    (global.fetch as any).mockResolvedValueOnce(first.response).mockResolvedValueOnce(second.response);

    let sub: { unsubscribe: () => void } | undefined;
    sub = await noRetryClient()
      .getAgentController('probe')
      .session('user-1')
      .subscribe({
        onEvent: () => {},
        onReconnect: () => sub?.unsubscribe(),
        reconnect: { maxRetries: 5, delayMs: 0 },
      });

    // Drop the first stream to trigger reconnect; onReconnect unsubscribes.
    first.enqueue(`data: ${JSON.stringify({ type: 'agent_start' })}\n\n`);
    await new Promise(r => setTimeout(r, 10));
    // Closing the first stream ends its pump, driving the reconnect.
    first.close();
    await new Promise(r => setTimeout(r, 30));

    expect(second.wasCancelled()).toBe(true);
  });

  it('does not call onError when a reconnect request rejects after unsubscribe', async () => {
    let rejectRequest!: (error: Error) => void;
    const first = controlledSseResponse();
    (global.fetch as any).mockResolvedValueOnce(first.response).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRequest = reject;
        }),
    );

    const onError = vi.fn();
    const sub = await noRetryClient()
      .getAgentController('probe')
      .session('user-1')
      .subscribe({
        onEvent: () => {},
        onError,
        reconnect: { maxRetries: 1, delayMs: 0 },
      });

    // Drop the first stream so the loop issues the reconnect request.
    first.close();
    await new Promise(r => setTimeout(r, 10));
    // Unsubscribe while the reconnect request is in flight, then reject it.
    sub.unsubscribe();
    rejectRequest(new Error('reconnect refused'));
    await new Promise(r => setTimeout(r, 10));

    expect(onError).not.toHaveBeenCalled();
  });

  describe('idleTimeoutMs', () => {
    // An established stream that never sends a byte and never closes — the
    // shape of a half-open connection after laptop sleep or a proxy timeout.
    const silentSseResponse = () =>
      new Response(new ReadableStream({ start() {} }), {
        status: 200,
        headers: new Headers({ 'Content-Type': 'text/event-stream' }),
      });

    // A stream that only ever sends heartbeat comments, like an idle healthy session.
    const heartbeatSseResponse = (intervalMs: number) => {
      let timer: ReturnType<typeof setInterval>;
      return new Response(
        new ReadableStream({
          start(controller) {
            timer = setInterval(() => controller.enqueue(new TextEncoder().encode(': heartbeat\n\n')), intervalMs);
          },
          cancel() {
            clearInterval(timer);
          },
        }),
        { status: 200, headers: new Headers({ 'Content-Type': 'text/event-stream' }) },
      );
    };

    // A stream open that never gets response headers; settles only on abort.
    const hangingFetch = (_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
      });

    const session = () => noRetryClient().getAgentController('code').session('user-1');

    it('reconnects when an established stream goes silent', async () => {
      const endEvent = { type: 'agent_end', reason: 'complete' };
      (global.fetch as any)
        .mockResolvedValueOnce(silentSseResponse())
        .mockResolvedValueOnce(openSseResponse([`data: ${JSON.stringify(endEvent)}\n\n`]));

      const order: string[] = [];
      const onError = vi.fn();
      const sub = await session().subscribe({
        onEvent: event => order.push(`event:${event.type}`),
        onReconnect: () => order.push('reconnect'),
        onError,
        reconnect: { maxRetries: 1, delayMs: 0 },
        idleTimeoutMs: 50,
      });

      await vi.waitFor(() => expect(order).toContain('event:agent_end'), { timeout: 1000, interval: 5 });
      sub.unsubscribe();

      expect(order).toEqual(['reconnect', 'event:agent_end']);
      expect(onError).not.toHaveBeenCalled();
      expect((global.fetch as any).mock.calls).toHaveLength(2);
    });

    it('calls onError when a stream goes silent and reconnect is off', async () => {
      (global.fetch as any).mockResolvedValueOnce(silentSseResponse());

      const onError = vi.fn();
      await session().subscribe({ onEvent: () => {}, onError, idleTimeoutMs: 50 });

      await new Promise(r => setTimeout(r, 100));

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0]![0]).toMatchObject({ name: 'AgentControllerStreamIdleError' });
      expect((global.fetch as any).mock.calls).toHaveLength(1);
    });

    it('keeps a stream that only receives heartbeats alive', async () => {
      (global.fetch as any).mockResolvedValueOnce(heartbeatSseResponse(15));

      const onError = vi.fn();
      const onReconnect = vi.fn();
      const sub = await session().subscribe({
        onEvent: () => {},
        onError,
        onReconnect,
        reconnect: { maxRetries: 1, delayMs: 0 },
        idleTimeoutMs: 50,
      });

      await new Promise(r => setTimeout(r, 200));
      sub.unsubscribe();

      expect(onError).not.toHaveBeenCalled();
      expect(onReconnect).not.toHaveBeenCalled();
      expect((global.fetch as any).mock.calls).toHaveLength(1);
    });

    it('never times out when idleTimeoutMs is 0', async () => {
      (global.fetch as any).mockResolvedValueOnce(silentSseResponse());

      const onError = vi.fn();
      const sub = await session().subscribe({
        onEvent: () => {},
        onError,
        reconnect: { maxRetries: 1, delayMs: 0 },
        idleTimeoutMs: 0,
      });

      await new Promise(r => setTimeout(r, 150));
      sub.unsubscribe();

      expect(onError).not.toHaveBeenCalled();
      expect((global.fetch as any).mock.calls).toHaveLength(1);
    });

    it('does not call onError when unsubscribed before the idle timer fires', async () => {
      (global.fetch as any).mockResolvedValueOnce(silentSseResponse());

      const onError = vi.fn();
      const sub = await session().subscribe({ onEvent: () => {}, onError, idleTimeoutMs: 50 });
      sub.unsubscribe();

      await new Promise(r => setTimeout(r, 100));

      expect(onError).not.toHaveBeenCalled();
      expect((global.fetch as any).mock.calls).toHaveLength(1);
    });

    it('rejects subscribe when opening the stream gets no response in time', async () => {
      (global.fetch as any).mockImplementationOnce(hangingFetch);

      const started = Date.now();
      await expect(session().subscribe({ onEvent: () => {}, idleTimeoutMs: 50 })).rejects.toMatchObject({
        name: 'AgentControllerStreamIdleError',
      });
      expect(Date.now() - started).toBeLessThan(1000);
      expect((global.fetch as any).mock.calls).toHaveLength(1);
    });

    it('rejects subscribe on a hung open even when fetch ignores the abort signal', async () => {
      (global.fetch as any).mockImplementationOnce(() => new Promise(() => {}));

      await expect(session().subscribe({ onEvent: () => {}, idleTimeoutMs: 50 })).rejects.toMatchObject({
        name: 'AgentControllerStreamIdleError',
      });
    });

    it('cancels the body of a response that arrives after the open timed out', async () => {
      const cancel = vi.fn();
      let resolveLate!: (response: Response) => void;
      (global.fetch as any).mockImplementationOnce(
        () =>
          new Promise<Response>(resolve => {
            resolveLate = resolve;
          }),
      );

      await expect(session().subscribe({ onEvent: () => {}, idleTimeoutMs: 50 })).rejects.toMatchObject({
        name: 'AgentControllerStreamIdleError',
      });

      resolveLate(
        new Response(new ReadableStream({ start() {}, cancel }), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      );
      await vi.waitFor(() => expect(cancel).toHaveBeenCalled(), { timeout: 1000, interval: 5 });
    });

    it('counts a hung reconnect open as a failed attempt and retries', async () => {
      const endEvent = { type: 'agent_end', reason: 'complete' };
      (global.fetch as any)
        .mockResolvedValueOnce(sseResponse([]))
        .mockImplementationOnce(hangingFetch)
        .mockResolvedValueOnce(openSseResponse([`data: ${JSON.stringify(endEvent)}\n\n`]));

      const onEvent = vi.fn();
      const onReconnect = vi.fn();
      const onError = vi.fn();
      const sub = await session().subscribe({
        onEvent,
        onReconnect,
        onError,
        reconnect: { maxRetries: 2, delayMs: 0 },
        idleTimeoutMs: 50,
      });

      await vi.waitFor(() => expect(onEvent).toHaveBeenCalledWith(endEvent), { timeout: 1000, interval: 5 });
      sub.unsubscribe();

      expect((global.fetch as any).mock.calls).toHaveLength(3);
      expect(onReconnect).toHaveBeenCalledTimes(1);
      expect(onEvent).toHaveBeenCalledWith(endEvent);
      expect(onError).not.toHaveBeenCalled();
    });
  });

  it('sends a notification signal', async () => {
    mockJson({ accepted: true, notificationId: 'n-1', decision: 'deliver', runId: 'run-1' });
    const result = await client
      .getAgentController('code')
      .session('user-1')
      .sendNotification({
        source: 'github',
        kind: 'pr_review',
        summary: 'PR #42 was approved',
        priority: 'high',
        payload: { pr: 42 },
      });

    const [url, init] = lastCall();
    expect(url).toBe('http://localhost:4111/api/agent-controller/code/sessions/user-1/notifications');
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body as string);
    expect(body.source).toBe('github');
    expect(body.kind).toBe('pr_review');
    expect(body.summary).toBe('PR #42 was approved');
    expect(body.priority).toBe('high');
    expect(result.accepted).toBe(true);
    expect(result.notificationId).toBe('n-1');
    expect(result.decision).toBe('deliver');
  });
});
