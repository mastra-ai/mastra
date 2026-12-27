import type { MastraDBMessage } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { expect, it, vi } from 'vitest';
import { Memory } from './index';

function message(status: 'running' | 'completed' | 'failed', taskId = 'job'): MastraDBMessage {
  const call = { toolCallId: 'x', toolName: 'lookup', args: {} };
  const invocation =
    status === 'failed'
      ? { ...call, state: 'output-error' as const, errorText: 'lookup failed' }
      : { ...call, state: 'result' as const, result: status === 'running' ? 'still running' : 'answer' };
  return {
    id: 'reply',
    threadId: 't',
    resourceId: 'r',
    role: 'assistant',
    createdAt: new Date(1000),
    content: {
      format: 2,
      parts: [
        {
          type: 'tool-invocation',
          toolInvocation: invocation,
          providerMetadata: { mastra: { backgroundTask: { taskId, status } } },
        },
      ],
      metadata: { backgroundTasks: { x: { taskId, startedAt: 1, ...(status !== 'running' && { completedAt: 2 }) } } },
      toolInvocations: invocation.state === 'result' ? [invocation] : [],
    },
  };
}

async function setup() {
  const storage = new InMemoryStore();
  const memory = new Memory({ storage });
  await memory.createThread({ threadId: 't', resourceId: 'r' });
  const store = (await storage.getStore('memory'))!;
  const read = async () => (await store.listMessagesById({ messageIds: ['reply'] })).messages[0]!;
  return { memory, other: new Memory({ storage }), store, read };
}

it.each(['completed', 'failed'] as const)('keeps a stored %s task when approval saves an older reply', async status => {
  const { memory, other, read } = await setup();
  const finished = message(status);
  await memory.saveMessages({ messages: [finished] });
  const resumed = message('running');
  resumed.content.parts.push(
    {
      type: 'tool-invocation',
      toolInvocation: { toolCallId: 'y', toolName: 'guarded', args: {}, state: 'result', result: 'approved' },
    },
    { type: 'text', text: 'new reply' },
  );
  await other.saveMessages({ messages: [resumed] });
  const saved = await read();
  expect(saved.content.parts).toMatchObject([finished.content.parts[0], ...resumed.content.parts.slice(1)]);
  expect(saved.content.metadata).toMatchObject(finished.content.metadata!);
  expect(JSON.stringify(saved.content.toolInvocations ?? [])).not.toContain('still running');
});

it.each(['suspendedTools', 'pendingToolApprovals'])('does not reopen a finished task in %s', async key => {
  const { memory, read } = await setup();
  await memory.saveMessages({ messages: [message('completed')] });
  const stale = message('running');
  const other = { toolCallId: 'y' };
  stale.content.metadata = {
    ...stale.content.metadata,
    [key]: {
      x: { toolCallId: 'x', taskId: 'job', type: 'suspension', runId: 'run' },
      y: other,
    },
  };
  await memory.saveMessages({ messages: [stale] });
  expect((await read()).content.metadata?.[key]).toEqual({ y: other });
});

it('does not replace another dispatch with the same tool call ID', async () => {
  const { memory, read } = await setup();
  await memory.saveMessages({ messages: [message('completed')] });
  const next = message('running', 'different');
  await memory.saveMessages({ messages: [next] });
  expect((await read()).content.parts[0]).toMatchObject(next.content.parts[0]!);
});

it('reads the finished row after a concurrent Memory save releases the message lock', async () => {
  const { memory, other, store, read } = await setup();
  const save = store.saveMessages.bind(store);
  let entered!: () => void;
  let release!: () => void;
  const writing = new Promise<void>(resolve => {
    entered = resolve;
  });
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  vi.spyOn(store, 'saveMessages').mockImplementationOnce(async input => {
    entered();
    await gate;
    return save(input);
  });
  const finished = message('completed');
  const first = memory.saveMessages({ messages: [finished] });
  await writing;
  const second = other.persistMessages([message('running')]);
  release();
  await Promise.all([first, second]);
  expect((await read()).content.parts[0]).toMatchObject(finished.content.parts[0]!);
});
