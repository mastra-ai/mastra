import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { AgentChatSession } from './session';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function text(id: string, value: string) {
  return [
    { type: 'text-start' as const, id },
    { type: 'text-delta' as const, id, delta: value },
    { type: 'text-end' as const, id },
  ];
}

/** Replies with each script in turn; a script may wait on a gate before finishing. */
function scriptedModel(scripts: Array<{ parts: any[]; finishReason?: 'stop' | 'tool-calls'; gate?: Promise<void> }>) {
  let call = 0;
  return new MockLanguageModelV2({
    doStream: async () => {
      const script = scripts[Math.min(call++, scripts.length - 1)]!;
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: [] });
          for (const part of script.parts) controller.enqueue(part);
          await script.gate;
          controller.enqueue({ type: 'finish', finishReason: script.finishReason ?? 'stop', usage });
          controller.close();
        },
      });
      return { rawCall: { rawPrompt: null, rawSettings: {} }, warnings: [], stream };
    },
  });
}

function setup(model: MockLanguageModelV2) {
  const lookup = vi.fn(async ({ q }: { q: string }) => ({ found: q }));
  const agent = new Agent({
    id: 'chat',
    name: 'chat',
    instructions: 'test',
    model,
    memory: new MockMemory({ storage: new InMemoryStore() }),
    tools: {
      lookup: createTool({
        id: 'lookup',
        description: 'look something up',
        inputSchema: z.object({ q: z.string() }),
        requireApproval: true,
        execute: lookup,
      }),
    },
  });
  const mastra = new Mastra({ agents: { agent }, storage: new InMemoryStore(), logger: false });
  return { agent: mastra.getAgent('agent'), lookup };
}

const sessions: AgentChatSession[] = [];
function open(agent: Agent<any, any, any, any>, threadId = 'thread-1') {
  const session = new AgentChatSession({ agent, resourceId: 'user-1', threadId });
  sessions.push(session);
  return session;
}

afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
});

const view = (session: AgentChatSession) =>
  session.state.items.map(item =>
    item.kind === 'tool'
      ? `tool:${item.toolName}:${item.status}`
      : `${item.kind}:${item.kind === 'error' ? '' : item.text}`,
  );

describe('AgentChatSession', () => {
  it('shows a reply streamed to a message, and the same conversation in a second client', async () => {
    const { agent } = setup(scriptedModel([{ parts: text('t', 'hi there') }]));
    const a = open(agent);
    const b = open(agent);
    await Promise.all([a.start(), b.start()]);

    await a.send('hello');

    await vi.waitFor(() => expect(view(a)).toEqual(['user:hello', 'assistant:hi there']));
    await vi.waitFor(() => expect(view(b)).toEqual(['user:hello', 'assistant:hi there']));
    await vi.waitFor(() => expect(a.state.runId).toBeNull());
  });

  it('shows a sent message right away and keeps one copy once the thread echoes it', async () => {
    const { agent } = setup(scriptedModel([{ parts: text('t', 'hi there') }]));
    const a = open(agent);
    await a.start();

    const sent = a.send('hello');
    expect(view(a)).toEqual(['user:hello']);
    await sent;

    await vi.waitFor(() => expect(view(a)).toEqual(['user:hello', 'assistant:hi there']));
    expect(a.state.items[0]!.id).not.toMatch(/^local:/);
  });

  it('loads stored history when attaching to an existing thread', async () => {
    const { agent } = setup(scriptedModel([{ parts: text('t', 'first reply') }]));
    const a = open(agent);
    await a.start();
    await a.send('first');
    await vi.waitFor(() => expect(a.state.runId).toBeNull());

    // The run's status can arrive just before its messages finish saving, so retry the attach.
    await vi.waitFor(async () => {
      const late = open(agent);
      await late.start();
      expect(view(late)).toEqual(['user:first', 'assistant:first reply']);
    });
  });

  it('queues a message sent while a run is active and runs it next', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const { agent } = setup(scriptedModel([{ parts: text('t1', 'one'), gate }, { parts: text('t2', 'two') }]));
    const session = open(agent);
    await session.start();

    await session.send('first');
    await vi.waitFor(() => expect(session.state.runId).not.toBeNull());
    await session.send('second');
    release();

    await vi.waitFor(() =>
      expect(view(session)).toEqual(['user:first', 'assistant:one', 'user:second', 'assistant:two']),
    );
  });

  it('aborts the active run', async () => {
    const { agent } = setup(scriptedModel([{ parts: text('t', 'partial'), gate: new Promise(() => {}) }]));
    const session = open(agent);
    await session.start();
    await session.send('go');
    await vi.waitFor(() => expect(view(session)).toContain('assistant:partial'));

    expect(session.abort()).toBe(true);

    await vi.waitFor(() => expect(session.state.runId).toBeNull());
  });

  it('pauses for tool approval and runs the tool once approved', async () => {
    const { agent, lookup } = setup(
      scriptedModel([
        {
          parts: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'lookup', input: '{"q":"docs"}' }],
          finishReason: 'tool-calls',
        },
        { parts: text('t', 'found it') },
      ]),
    );
    const session = open(agent);
    const watcher = open(agent);
    await Promise.all([session.start(), watcher.start()]);

    await session.send('look up docs');
    await vi.waitFor(() =>
      expect(session.state.pendingApproval).toMatchObject({
        toolCallId: 'call-1',
        toolName: 'lookup',
        args: { q: 'docs' },
      }),
    );
    expect(view(session)).toContain('tool:lookup:awaiting-approval');
    expect(lookup).not.toHaveBeenCalled();

    await session.respondToApproval(true);

    await vi.waitFor(() =>
      expect(view(watcher)).toEqual(['user:look up docs', 'tool:lookup:done', 'assistant:found it']),
    );
    expect(session.state.pendingApproval).toBeNull();
    expect(lookup).toHaveBeenCalledOnce();
  });

  it('shows a pending approval to a client that attaches while the run waits', async () => {
    const { agent, lookup } = setup(
      scriptedModel([
        {
          parts: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'lookup', input: '{"q":"x"}' }],
          finishReason: 'tool-calls',
        },
        { parts: text('t', 'declined, moving on') },
      ]),
    );
    const first = open(agent);
    await first.start();
    await first.send('go');
    await vi.waitFor(() => expect(first.state.pendingApproval).not.toBeNull());

    const late = open(agent);
    await late.start();
    await vi.waitFor(() => expect(late.state.pendingApproval?.toolCallId).toBe('call-1'));

    await late.respondToApproval(false);

    await vi.waitFor(() => expect(view(first)).toContain('assistant:declined, moving on'));
    expect(lookup).not.toHaveBeenCalled();
  });
});
