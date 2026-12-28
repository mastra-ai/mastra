import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MASTRA_THREAD_BRANCH_METADATA_KEY, MASTRA_THREAD_BRANCH_STATE_METADATA_KEY } from '@mastra/core/memory';
import type { MemoryStorage } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { Memory } from '@mastra/memory';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { z } from 'zod';

import { extractRunIdFromMessages } from '../../../../../client-sdks/react/src/agent/extractRunIdFromMessages';
import { extractSuspendedToolsFromMessages } from '../../../../core/src/loop/shared/auto-resume-system-message';
import { resolveFrameworkSuspendedToolRunId } from '../../../../core/src/loop/shared/suspended-tool-run-id';

interface BranchingTestContext {
  memory: Memory;
  cleanup?: () => Promise<void>;
}

const baseTime = new Date('2026-03-01T00:00:00.000Z');

function message(id: string, threadId: string, resourceId: string, offset = 0): MastraDBMessage {
  return {
    id,
    threadId,
    resourceId,
    role: 'user',
    content: { format: 2, parts: [{ type: 'text', text: id }] },
    createdAt: new Date(baseTime.getTime() + offset),
  };
}

export function getBranchingTests(name: string, createContext: () => Promise<BranchingTestContext>): void {
  describe(`shared-history branching contract (${name})`, () => {
    let context: BranchingTestContext;

    beforeEach(async () => {
      context = await createContext();
    });

    afterEach(async () => {
      await context.memory.settled();
      await context.cleanup?.();
    });

    function waiting(id: string, calls: string[]) {
      const row = message(id, 'root', 'r');
      row.role = 'assistant';
      row.content.metadata = {
        pendingToolApprovals: Object.fromEntries(
          calls.map(toolCallId => [toolCallId, { toolCallId, runId: 'parent-run' }]),
        ),
      };
      for (const toolCallId of calls)
        row.content.parts.push({
          type: 'tool-invocation',
          toolInvocation: { state: 'call', toolName: 'ask', toolCallId, args: {} },
        });
      return row;
    }

    it.each(['suspended', 'approval', 'no-id', 'prompt-only', 'legacy', 'mixed'])(
      'does not expose the parent resume request in a %s copy',
      async shape => {
        const { memory } = context;
        await memory.createThread({ threadId: 'root', resourceId: 'r' });
        const row = waiting('b', shape === 'mixed' ? ['x', 'y'] : ['x']);
        delete row.content.metadata;
        const request = { toolName: 'ask', runId: 'parent-run', type: 'suspension' };
        const x = { ...request, toolCallId: 'x' };
        const done = { ...request, toolCallId: 'done', resumed: true };
        const task = { toolCallId: 'done', status: 'completed' };
        if (shape === 'legacy') {
          row.content.metadata = { suspendedTools: { ask: x } };
        } else if (shape === 'mixed') {
          row.content.metadata = {
            suspendedTools: { ask: x },
            pendingToolApprovals: { ask: { ...request, type: 'approval', toolCallId: 'y' } },
            backgroundTasks: { ask: x, y: task, x2: { toolCallId: 'y' } },
          };
          row.content.parts.push(
            {
              type: 'tool-invocation',
              toolInvocation: { state: 'result', toolName: 'ask', toolCallId: 'done', args: {}, result: 'OK' },
            },
            { type: 'data-tool-call-suspended', data: done },
            { type: 'data-tool-call-approval', data: { ...x, resumed: true } },
          );
        } else {
          if (shape === 'prompt-only') row.content.parts.shift();
          row.content.parts.push(
            shape === 'approval'
              ? { type: 'data-tool-call-approval', data: { ...x, type: 'approval' } }
              : { type: 'data-tool-call-suspended', data: shape === 'no-id' ? request : x },
          );
        }
        await memory.saveMessages({ messages: [message('a', 'root', 'r'), row] });
        const read = async (threadId: string) =>
          (await memory.recall({ threadId, resourceId: 'r', perPage: false })).messages;
        const before = structuredClone(await read('root'));
        const child = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'b' });
        const parent = await read('root');
        expect(parent).toEqual(before);
        expect(extractSuspendedToolsFromMessages(parent).length).toBeGreaterThan(0);
        const messages = await read(child.thread.id);
        expect(extractSuspendedToolsFromMessages(messages)).toEqual([]);
        const copy = messages.find(m => m.role === 'assistant');
        if (shape === 'prompt-only') {
          expect(copy).toBeUndefined();
          expect(child.copiedMessageIds).toBeUndefined();
        } else if (shape === 'mixed') {
          expect(copy?.content.parts).toEqual([row.content.parts[0], ...row.content.parts.slice(3, 5)]);
          expect(copy?.content.metadata?.backgroundTasks).toEqual({ y: task });
        } else {
          expect(copy?.content.parts).toEqual([{ type: 'text', text: 'b' }]);
        }
      },
    );

    function networkRow(id: string, key: 'requireApprovalMetadata' | 'suspendedTools' | undefined, offset: number) {
      const row = message(id, 'root', 'r', offset);
      row.role = 'assistant';
      row.content.parts = [{ type: 'text', text: JSON.stringify({ isNetwork: true, primitiveId: 'ask' }) }];
      row.content.metadata = {
        mode: 'network',
        ...(key ? { [key]: { ask: { toolName: 'ask', runId: 'parent-run', resumeSchema: '{}' } } } : {}),
      };
      return row;
    }

    it.each(['requireApprovalMetadata', 'suspendedTools'] as const)(
      'does not expose a network run waiting through %s',
      async key => {
        const { memory } = context;
        await memory.createThread({ threadId: 'root', resourceId: 'r' });
        const row = networkRow('b', key, 1);
        await memory.saveMessages({ messages: [message('a', 'root', 'r'), row, message('c', 'root', 'r', 2)] });
        const read = async (threadId: string) =>
          (await memory.recall({ threadId, resourceId: 'r', perPage: false })).messages;
        const before = structuredClone(await read('root'));
        const child = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'c' });
        expect(await read('root')).toEqual(before);
        const messages = await read(child.thread.id);
        expect(messages.map(m => m.content.parts)).toEqual([
          [{ type: 'text', text: 'a' }],
          row.content.parts,
          [{ type: 'text', text: 'c' }],
        ]);
        for (const m of messages) {
          expect(m.content.metadata?.requireApprovalMetadata).toBeUndefined();
          expect(m.content.metadata?.suspendedTools).toBeUndefined();
        }
        expect(Object.keys(child.copiedMessageIds ?? {})).toEqual(['b', 'c']);
      },
    );

    for (const key of ['requireApprovalMetadata', 'suspendedTools'] as const) {
      it.each(['network', 'ordinary'])(`isolates ${key} even after a later %s reply`, async kind => {
        const { memory } = context;
        await memory.createThread({ threadId: 'root', resourceId: 'r' });
        const reply = kind === 'network' ? networkRow('c', undefined, 2) : message('c', 'root', 'r', 2);
        reply.role = 'assistant';
        await memory.saveMessages({
          messages: [message('a', 'root', 'r'), networkRow('b', key, 1), reply, message('d', 'root', 'r', 3)],
        });
        const read = async (threadId: string) =>
          (await memory.recall({ threadId, resourceId: 'r', perPage: false })).messages;
        const runId = (messages: MastraDBMessage[]) =>
          resolveFrameworkSuspendedToolRunId({
            messages,
            toolName: 'ask',
            toolCallId: 'ask',
            resumeSource: 'framework',
          });
        const before = structuredClone(await read('root'));
        expect(extractRunIdFromMessages(before)).toBe('parent-run');
        if (key === 'suspendedTools') {
          expect(extractSuspendedToolsFromMessages(before)[0]?.runId).toBe('parent-run');
          expect(runId(before)).toBe('parent-run');
        }
        const child = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'd' });
        expect(await read('root')).toEqual(before);
        const messages = await read(child.thread.id);
        expect(extractSuspendedToolsFromMessages(messages)).toEqual([]);
        expect(runId(messages)).toBeUndefined();
        expect(extractRunIdFromMessages(messages)).toBeUndefined();
        expect(Object.keys(child.copiedMessageIds ?? {})).toEqual(['b', 'c', 'd']);
        expect(messages.map(m => m.content.parts)).toEqual(before.map(m => m.content.parts));
        for (const m of messages) {
          expect(m.content.metadata?.requireApprovalMetadata).toBeUndefined();
          expect(m.content.metadata?.suspendedTools).toBeUndefined();
        }
      });
    }

    it.each([
      'suspendedTools',
      'pendingToolApprovals',
      'data-tool-call-suspended',
      'data-tool-call-approval',
      'running',
    ] as const)('isolates running background tasks: %s', async shape => {
      const { memory } = context;
      await memory.createThread({ threadId: 'root', resourceId: 'r' });
      const row = message('b', 'root', 'r', 1);
      row.role = 'assistant';
      const task = (toolCallId: string, status: 'running' | 'completed') => ({
        type: 'tool-invocation' as const,
        toolInvocation: {
          state: 'result' as const,
          toolName: 'ask',
          toolCallId,
          args: {},
          result: status === 'running' ? 'working' : 'finished',
        },
        providerMetadata: { mastra: { backgroundTask: { taskId: toolCallId, status } } },
      });
      const done = task('done', 'completed');
      row.content.parts = [task('x', 'running'), done];
      const finished = { taskId: 'done', completedAt: 10 };
      row.content.metadata = { backgroundTasks: { x: { taskId: 'x' }, done: finished } };
      const request = { toolName: 'ask', toolCallId: 'x', runId: 'parent-run' };
      if (shape === 'suspendedTools' || shape === 'pendingToolApprovals')
        row.content.metadata[shape] = { ask: request };
      else if (shape !== 'running') row.content.parts.push({ type: shape, data: request });
      await memory.saveMessages({ messages: [message('a', 'root', 'r'), row, message('c', 'root', 'r', 2)] });
      const read = async (threadId: string) =>
        (await memory.recall({ threadId, resourceId: 'r', perPage: false })).messages;
      const before = structuredClone(await read('root'));
      const child = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'c' });
      const parent = await read('root');
      expect(parent).toEqual(before);
      const messages = await read(child.thread.id);
      expect(extractSuspendedToolsFromMessages(messages)).toEqual([]);
      expect(child.branch.branchPointMessageId).toBe('a');
      if (shape !== 'running') expect(extractSuspendedToolsFromMessages(parent)).toMatchObject([{ toolCallId: 'x' }]);
      const copied = messages.find(m => m.role === 'assistant')!;
      expect(copied.content.parts).toEqual([done]);
      expect(copied.content.metadata?.backgroundTasks).toEqual({ done: finished });
      const settled = structuredClone(row);
      settled.content.parts = [task('x', 'completed'), done];
      settled.content.metadata = { backgroundTasks: { x: { taskId: 'x', completedAt: 20 }, done: finished } };
      await memory.saveMessages({ messages: [settled] });
      expect((await read('root')).find(m => m.id === 'b')?.content.parts).toEqual(settled.content.parts);
      expect(await read(child.thread.id)).toEqual(messages);
    });

    it('saves a new turn with an activation marker but refuses edits to the shared reply', async () => {
      const { memory } = context;
      await memory.createThread({ threadId: 'root', resourceId: 'r' });
      const reply = message('b', 'root', 'r', 1);
      reply.role = 'assistant';
      const app = { type: 'data-app' as const, data: { parts: [] } };
      reply.content.parts.push(app);
      await memory.saveMessages({ messages: [message('a', 'root', 'r'), reply] });
      await memory.branchThread({ threadId: 'root', branchPointMessageId: 'b' });
      const store = (await memory.storage.getStore('memory'))!;
      const read = async () => (await store.listMessages({ threadId: 'root', perPage: false })).messages;
      const before = structuredClone(await read());
      const marker = { type: 'data-om-activation' as const, data: { cycleId: 'cycle' } };
      const marked = structuredClone(before[1]!);
      marked.content.parts.push(marker);
      const changed = structuredClone(marked);
      changed.content.parts[0] = { type: 'text', text: 'changed' };
      const added = structuredClone(marked);
      added.content.parts.push({ type: 'text', text: 'more' });
      const nested = structuredClone(before[1]!);
      nested.content.parts[1] = { ...app, data: { parts: [marker] } };
      for (const edit of [changed, added, nested]) {
        await expect(memory.saveMessages({ messages: [edit, message('c', 'root', 'r', 2)] })).rejects.toThrow(
          /referenced branch prefix/,
        );
        expect(await read()).toStrictEqual(before);
      }
      await memory.saveMessages({ messages: [marked, message('c', 'root', 'r', 2)] });
      const after = await read();
      expect(after.map(row => row.id)).toEqual(['a', 'b', 'c']);
      expect(after.slice(0, 2)).toStrictEqual(before);
    });

    it('keeps shared rows unchanged when the first seal arrives with a new row', async () => {
      const { memory } = context;
      await memory.createThread({ threadId: 'root', resourceId: 'r' });
      const reply = message('b', 'root', 'r', 1);
      reply.role = 'assistant';
      await memory.saveMessages({ messages: [message('a', 'root', 'r'), reply] });
      await memory.branchThread({ threadId: 'root', branchPointMessageId: 'b' });
      const store = (await memory.storage.getStore('memory'))!;
      const read = async () => (await store.listMessages({ threadId: 'root', perPage: false })).messages;
      const before = structuredClone(await read());
      const sealed = structuredClone(before);
      for (const row of sealed) {
        row.content.metadata = { mastra: { sealed: true, responseBoundary: true } };
        Object.assign(row.content.parts[0], { metadata: { mastra: { sealedAt: 3 } } });
        const edit = structuredClone(row);
        edit.content.metadata = { ...edit.content.metadata, app: { sealed: true } };
        await expect(memory.saveMessages({ messages: [edit] })).rejects.toThrow(/referenced branch prefix/);
      }
      await memory.saveMessages({ messages: [...sealed, message('c', 'root', 'r', 2)] });
      const after = await read();
      expect(after.map(row => row.id)).toEqual(['a', 'b', 'c']);
      expect(after.slice(0, 2)).toStrictEqual(before);
    });

    it.each([false, true])(
      'keeps the first turn that triggers buffering after a branch (background: %s)',
      async background => {
        const storage = context.memory.storage;
        const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
        const observer = new MockLanguageModelV2({
          doStream: async () => ({
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 'o' },
              { type: 'text-delta', id: 'o', delta: '<observations>\n- Discussed the coast trip.\n</observations>' },
              { type: 'text-end', id: 'o' },
              { type: 'finish', finishReason: 'stop', usage },
            ]),
          }),
        });
        // Branching clones the OM record. Keep the mock's functions off its own enumerable properties.
        const memory = new Memory({ storage, options: { observationalMemory: { model: Object.create(observer) } } });
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
          release = resolve;
        });
        let calls = 0;
        const agent = new Agent({
          id: 'parent',
          name: 'Parent',
          instructions: 'Help.',
          memory,
          model: new MockLanguageModelV2({
            doStream: async () => ({
              stream:
                background && ++calls === 3
                  ? convertArrayToReadableStream([
                      { type: 'stream-start', warnings: [] },
                      { type: 'tool-call', toolCallId: 'x', toolName: 'job', input: '{}' },
                      { type: 'finish', finishReason: 'tool-calls', usage },
                    ])
                  : convertArrayToReadableStream([
                      { type: 'stream-start', warnings: [] },
                      { type: 'text-start', id: 't' },
                      { type: 'text-delta', id: 't', delta: 'Acknowledged' },
                      { type: 'text-end', id: 't' },
                      { type: 'finish', finishReason: 'stop', usage },
                    ]),
            }),
          }),
          tools: background
            ? {
                job: createTool({
                  id: 'job',
                  description: 'Job',
                  inputSchema: z.object({}),
                  background: { enabled: true },
                  execute: async () => {
                    await gate;
                    return 'job-finished';
                  },
                }),
              }
            : {},
        });
        const mastra = new Mastra({
          storage,
          agents: { parent: agent },
          backgroundTasks: { enabled: true },
          logger: false,
        });
        const threadId = crypto.randomUUID();
        const ask = async (text: string) => {
          const stream = await agent.stream(text, { memory: { thread: threadId, resource: 'r' } });
          await stream.consumeStream();
          await memory.settled();
        };
        const read = async () =>
          (await new Memory({ storage }).recall({ threadId, resourceId: 'r', perPage: false })).messages;
        try {
          await ask('small one');
          await ask('small two');
          await memory.branchThread({ threadId, branchPointMessageId: (await read()).at(-1)!.id });
          const long = 'Fact about the coast trip. '.repeat(1400).trim();
          await ask(long);
          release();
          await vi.waitFor(
            async () => {
              const rows = await read();
              expect(
                rows.some(
                  row =>
                    row.role === 'user' && row.content.parts.some(part => part.type === 'text' && part.text === long),
                ),
              ).toBe(true);
              if (background)
                expect(
                  rows.some(row =>
                    row.content.parts.some(
                      part =>
                        part.type === 'tool-invocation' &&
                        part.toolInvocation.state === 'result' &&
                        part.toolInvocation.result === 'job-finished',
                    ),
                  ),
                ).toBe(true);
            },
            { timeout: 5000 },
          );
          expect(observer.doStreamCalls.length).toBeGreaterThan(0);
        } finally {
          release();
          await mastra.backgroundTaskManager!.shutdown();
          await memory.settled();
        }
      },
      20000,
    );

    it.each(['seal', 'estimate', 'undefined', 'assistant'])(
      'keeps the original shared row on a repeated flush: %s',
      async mode => {
        const { memory } = context;
        await memory.createThread({ threadId: 'root', resourceId: 'r' });
        const first = message('a', 'root', 'r');
        first.type = 'text';
        if (mode === 'assistant') first.role = 'assistant';
        first.content.metadata = { label: 'keep' };
        Object.assign(first.content.parts[0], { metadata: { mastra: { sealedAt: 1 } } });
        await memory.saveMessages({ messages: [first, message('b', 'root', 'r', 1)] });
        await memory.branchThread({ threadId: 'root', branchPointMessageId: 'b' });
        const store = (await memory.storage.getStore('memory'))!;
        const read = async () => (await store.listMessages({ threadId: 'root', perPage: false })).messages;
        const before = structuredClone(await read());
        const input = structuredClone(before[0]!);
        if (mode === 'assistant') delete input.type;
        if (mode === 'undefined') input.content.metadata = { label: 'keep', optional: undefined };
        if (mode === 'seal') Object.assign(input.content.parts[0], { metadata: { mastra: { sealedAt: 3 } } });
        if (mode === 'estimate')
          Object.assign(input.content.parts[0], { providerMetadata: { mastra: { tokenEstimate: { tokens: 3 } } } });
        await memory.saveMessages({ messages: [input] });
        expect(await read()).toStrictEqual(before);
        input.content.metadata = { label: 'keep', app: { mastra: { sealedAt: 3 } } };
        await expect(memory.saveMessages({ messages: [input] })).rejects.toThrow(/referenced branch prefix/);
      },
    );

    it('accepts a repeated shared input but refuses real changes atomically', async () => {
      const { memory } = context;
      await memory.createThread({ threadId: 'root', resourceId: 'r' });
      const first = message('a', 'root', 'r');
      first.type = 'text';
      first.content.parts.push({ type: 'text', text: 'tail' });
      const second = message('b', 'root', 'r', 1);
      await memory.saveMessages({ messages: [first, second] });
      await memory.branchThread({ threadId: 'root', branchPointMessageId: 'b' });
      const store = (await memory.storage.getStore('memory'))!;
      const read = async () => (await store.listMessages({ threadId: 'root', perPage: false })).messages;
      const before = structuredClone(await read());
      const input = structuredClone(first);
      delete input.type;
      Object.assign(input.content, {
        metadata: undefined,
        reasoning: undefined,
        experimental_attachments: undefined,
        toolInvocations: undefined,
      });
      await memory.saveMessages({ messages: [input] });
      expect(await read()).toStrictEqual(before);
      const changes: ((row: MastraDBMessage) => void)[] = [
        row => {
          row.content.parts[0] = { type: 'text', text: 'changed' };
        },
        row => {
          row.content.metadata = { label: 'changed' };
        },
        row => {
          row.createdAt = new Date(baseTime.getTime() + 200);
        },
        row => {
          row.role = 'assistant';
        },
        row => {
          row.content.parts.push({ type: 'text', text: 'extra' });
        },
        row => {
          row.content.parts.pop();
        },
        row => {
          row.content.toolInvocations = [];
        },
        row => {
          row.type = '';
        },
        row => {
          row.type = 'tool-call';
        },
        row => {
          Object.assign(row, { type: null });
        },
      ];
      for (const change of changes) {
        const row = structuredClone(input);
        change(row);
        await expect(memory.saveMessages({ messages: [row] })).rejects.toThrow(/referenced branch prefix/);
      }
      await expect(
        memory.saveMessages({ messages: [input, message('new', 'root', 'r', 2), { ...second, type: 'other' }] }),
      ).rejects.toThrow(/referenced branch prefix/);
      expect(await read()).toStrictEqual(before);
    });

    it('shares only the unavoidable first running row and isolates the next task', async () => {
      const { memory } = context;
      await memory.createThread({ threadId: 'root', resourceId: 'r' });
      function task(id: string, offset: number, status = 'running') {
        const row = message(id, 'root', 'r', offset);
        row.role = 'assistant';
        row.content.parts = [
          {
            type: 'tool-invocation',
            toolInvocation: { state: 'result', toolName: 'job', toolCallId: id, args: {}, result: status },
            providerMetadata: { mastra: { backgroundTask: { taskId: id, status } } },
          },
        ];
        return row;
      }
      await memory.saveMessages({ messages: [task('a', 0), task('b', 1), message('c', 'root', 'r', 2)] });
      const child = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'c' });
      expect(child.branch.branchPointMessageId).toBe('a');
      expect(Object.keys(child.copiedMessageIds!)).toEqual(['c']);
      await expect(memory.saveMessages({ messages: [task('a', 0, 'completed')] })).rejects.toThrow(
        /referenced branch prefix/,
      );
      await memory.saveMessages({ messages: [task('b', 1, 'completed')] });
    });

    it.each(['completed', 'failed', 'cancelled', 'before', 'during', 'pair'] as const)(
      'keeps background work on the parent: %s',
      async mode => {
        // The completion turn does not inherit per-call memory options, so recent history must come from the instance.
        const memory = new Memory({
          storage: context.memory.storage,
          options: { lastMessages: 20, generateTitle: false },
        });
        let release!: () => void;
        const gate = new Promise<void>(r => {
          release = r;
        });
        const tool = createTool({
          id: 'job',
          description: 'Job',
          inputSchema: z.object({}),
          background: { enabled: true },
          execute: async () => {
            await gate;
            if (mode === 'failed') throw new Error('job-failure');
            return 'job-finished';
          },
        });
        const prompts: string[] = [];
        const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
        const model = new MockLanguageModelV2({
          doStream: async ({ prompt }) => {
            prompts.push(JSON.stringify(prompt));
            const call = prompts.length === 1;
            return {
              stream: call
                ? convertArrayToReadableStream([
                    { type: 'stream-start', warnings: [] },
                    ...(mode === 'pair' ? ['x', 'y'] : ['x']).map(toolCallId => ({
                      type: 'tool-call' as const,
                      toolCallId,
                      toolName: 'job',
                      input: '{}',
                    })),
                    { type: 'finish', finishReason: 'tool-calls', usage },
                  ])
                : convertArrayToReadableStream([
                    { type: 'stream-start', warnings: [] },
                    { type: 'text-start', id: 't' },
                    { type: 'text-delta', id: 't', delta: 'Acknowledged' },
                    { type: 'text-end', id: 't' },
                    { type: 'finish', finishReason: 'stop', usage },
                  ]),
            };
          },
        });
        const agent = new Agent({
          id: 'parent',
          name: 'Parent',
          instructions: 'Help.',
          memory,
          model,
          tools: { job: tool },
        });
        const mastra = new Mastra({
          storage: memory.storage,
          agents: { parent: agent },
          backgroundTasks: { enabled: true },
          logger: false,
        });
        const manager = mastra.backgroundTaskManager!;
        const read = async (threadId: string) =>
          (await memory.recall({ threadId, resourceId: 'r', perPage: false })).messages;
        const ask = async (text: string) => {
          const stream = await agent.stream(text, {
            memory: { thread: 'root', resource: 'r', options: { lastMessages: 20 } },
          });
          await stream.consumeStream();
          await memory.settled();
        };
        try {
          await ask('start');
          await ask('later question');
          const last = (await read('root')).at(-1)!;
          const fork = () => memory.branchThread({ threadId: 'root', branchPointMessageId: last.id });
          const tasks = (await manager.listTasks({})).tasks;
          expect(tasks).toHaveLength(mode === 'pair' ? 2 : 1);
          if (mode === 'before') {
            release();
            await vi.waitFor(async () => expect(JSON.stringify(await read('root'))).toContain('job-finished'));
            await vi.waitFor(() =>
              expect(
                prompts.some(p => p.includes('placeholder has now been replaced') && p.includes('job-finished')),
              ).toBe(true),
            );
            await memory.settled();
            expect((await fork()).copiedMessageIds).toBeUndefined();
            return;
          }
          let child;
          if (mode === 'during') {
            const store = (await memory.storage.getStore('memory'))!;
            const save = store.saveMessages.bind(store);
            const spy = vi.spyOn(store, 'saveMessages').mockImplementationOnce(async args => {
              release();
              return save(args);
            });
            try {
              child = await fork();
              expect(spy).toHaveBeenCalled();
            } finally {
              spy.mockRestore();
            }
          }
          child ??= await fork();
          const rows = structuredClone(await read(child.thread.id));
          const nested = await memory.branchThread({
            threadId: child.thread.id,
            branchPointMessageId: rows.at(-1)!.id,
          });
          if (mode === 'cancelled' || mode === 'pair') await manager.cancel(tasks[0]!.id);
          release();
          if (mode === 'cancelled') expect((await manager.listTasks({})).tasks[0]?.status).toBe('cancelled');
          else {
            const expected = mode === 'failed' ? 'job-failure' : 'job-finished';
            await vi.waitFor(async () => expect(JSON.stringify(await read('root'))).toContain(expected), {
              timeout: 5000,
            });
            await vi.waitFor(
              () =>
                expect(prompts.some(p => p.includes('placeholder has now been replaced') && p.includes(expected))).toBe(
                  true,
                ),
              { timeout: 5000 },
            );
          }
          expect(await read(child.thread.id)).toEqual(rows);
          for (const id of [child.thread.id, nested.thread.id]) {
            const text = JSON.stringify(await read(id));
            expect(text).toContain('later question');
            expect(text).not.toMatch(/backgroundTask|job-finished|job-failure/);
            for (const task of tasks) expect(text).not.toContain(task.id);
          }
        } finally {
          release();
          await manager.shutdown();
        }
      },
      20000,
    );

    it.each(['result', 'output-denied'] as const)(
      'allows parent %s after branching at a waiting approval',
      async state => {
        const { memory } = context;
        await memory.createThread({ threadId: 'root', resourceId: 'r' });
        const row = waiting('b', ['x']);
        await memory.saveMessages({ messages: [message('a', 'root', 'r'), row] });
        const child = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'b' });
        const settled = structuredClone(row);
        delete settled.content.metadata;
        const call = { toolCallId: 'x', toolName: 'ask', args: {} };
        settled.content.parts[1] = {
          type: 'tool-invocation',
          toolInvocation:
            state === 'result'
              ? { ...call, state, result: 'parent-only' }
              : { ...call, state, approval: { id: 'x', approved: false } },
        };
        await memory.saveMessages({ messages: [settled] });
        const rows = await memory.recall({ threadId: child.thread.id, resourceId: 'r', perPage: false });
        expect(rows.messages.map(m => m.content.parts)).toEqual([
          [{ type: 'text', text: 'a' }],
          [{ type: 'text', text: 'b' }],
        ]);
        expect(JSON.stringify(rows.messages)).not.toContain('parent-run');
      },
    );

    it.each(['suspended', 'running'])('saves the parent result after branching at a %s tool', async mode => {
      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      let executing = false;
      const { memory } = context;
      const ask = createTool({
        id: 'ask',
        description: 'Wait for an answer',
        requireApproval: mode === 'running',
        inputSchema: z.object({}),
        suspendSchema: z.object({}),
        resumeSchema: z.object({ ok: z.boolean() }),
        execute: async (_, ctx) => {
          if (mode === 'running') {
            executing = true;
            await gate;
          } else if (!ctx?.agent?.resumeData) return ctx?.agent?.suspend({});
          return { answered: true };
        },
      });
      let calls = 0;
      const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
      const model = new MockLanguageModelV2({
        doStream: async () => ({
          stream:
            calls++ === 0
              ? convertArrayToReadableStream([
                  { type: 'stream-start', warnings: [] },
                  { type: 'tool-call', toolCallId: 'wait', toolName: 'ask', input: '{}' },
                  { type: 'finish', finishReason: 'tool-calls', usage },
                ])
              : convertArrayToReadableStream([
                  { type: 'stream-start', warnings: [] },
                  { type: 'text-start', id: 't' },
                  { type: 'text-delta', id: 't', delta: 'Done' },
                  { type: 'text-end', id: 't' },
                  { type: 'finish', finishReason: 'stop', usage },
                ]),
        }),
      });
      const parent = new Agent({ id: 'parent', name: 'Parent', instructions: 'Ask.', memory, model, tools: { ask } });
      const mastra = new Mastra({ storage: memory.storage, agents: { parent }, logger: false });
      const agent = mastra.getAgent('parent');
      const options = { thread: 'root', resource: 'r', options: { lastMessages: 10 } };
      const first = await agent.stream('Ask', { memory: options });
      await first.consumeStream();
      const read = async (threadId: string) =>
        (await memory.recall({ threadId, resourceId: 'r', threadConfig: { lastMessages: 10 } })).messages;
      const last = (await read('root')).at(-1)!;
      const fork = () => memory.branchThread({ threadId: 'root', branchPointMessageId: last.id });
      const resume = { runId: first.runId, toolCallId: 'wait', memory: options };
      let child;
      if (mode === 'suspended') {
        expect(last.content.metadata?.suspendedTools).toHaveProperty('wait');
        const before = structuredClone(await read('root'));
        child = await fork();
        expect(await read('root')).toEqual(before);
        expect(extractSuspendedToolsFromMessages(before)).toMatchObject([{ toolCallId: 'wait' }]);
        expect(extractSuspendedToolsFromMessages(await read(child.thread.id))).toEqual([]);
        const resumed = await agent.resumeStream({ ok: true }, resume);
        await resumed.consumeStream();
      } else {
        const approved = agent.approveToolCall(resume).then(stream => stream.consumeStream());
        try {
          await vi.waitFor(async () => {
            expect(executing).toBe(true);
            const current = (await read('root')).find(m => m.id === last.id)!;
            expect(current.content.metadata?.pendingToolApprovals).toBeUndefined();
            expect(current.content.metadata?.suspendedTools).toBeUndefined();
          });
          child = await fork();
        } finally {
          release();
          await approved;
        }
      }
      expect(JSON.stringify(await read('root'))).toContain('"answered":true');
      expect(JSON.stringify(await read(child.thread.id))).not.toMatch(/suspendedTools|"wait"|"answered"/);
    });

    it('removes orphan reasoning but keeps reasoning paired with a finished tool', async () => {
      const { memory } = context;
      await memory.createThread({ threadId: 'root', resourceId: 'r' });
      const row = waiting('b', ['x']);
      row.content.parts.splice(
        0,
        1,
        { type: 'reasoning', reasoning: 'keep', details: [] },
        {
          type: 'tool-invocation',
          toolInvocation: { state: 'result', toolCallId: 'done', toolName: 'ask', args: {}, result: 'ok' },
        },
        { type: 'reasoning', reasoning: 'orphan', details: [] },
      );
      await memory.saveMessages({ messages: [message('a', 'root', 'r'), row] });
      const child = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'b' });
      const rows = await memory.recall({ threadId: child.thread.id, resourceId: 'r', perPage: false });
      expect(rows.messages.at(-1)?.content.parts).toMatchObject([
        { type: 'reasoning', reasoning: 'keep' },
        { type: 'tool-invocation', toolInvocation: { toolCallId: 'done' } },
      ]);
    });

    it('keeps older facts from the active summary when a waiting call follows observation markers', async () => {
      const memory = new Memory({
        storage: context.memory.storage,
        options: { observationalMemory: { enabled: true, scope: 'thread' }, generateTitle: false },
      });
      await memory.createThread({ threadId: 'root', resourceId: 'r' });
      const earlier = message('a', 'root', 'r');
      earlier.content.parts.push({
        type: 'data-om-observation-end',
        data: { cycleId: 'old', operationType: 'observation' },
      });
      const row = waiting('b', ['x']);
      row.createdAt = new Date(earlier.createdAt.getTime() + 1000);
      await memory.saveMessages({ messages: [earlier, row] });
      const store = (await memory.storage.getStore('memory'))!;
      const record = await store.initializeObservationalMemory({
        threadId: 'root',
        resourceId: 'r',
        scope: 'thread',
        config: {},
      });
      await store.updateActiveObservations({
        id: record.id,
        observations: '* Project Atlas ships to Paris',
        tokenCount: 8,
        lastObservedAt: row.createdAt,
        observedMessageIds: ['b'],
      });
      const child = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'b' });
      const ctx = await memory.getContext({ threadId: child.thread.id, resourceId: 'r' });
      expect(ctx.systemMessage).toContain('Project Atlas ships to Paris');
      expect(ctx.omRecord?.lastObservedAt).toEqual(earlier.createdAt);
    });

    it('shares a completed call even when its old approval metadata remains', async () => {
      const { memory } = context;
      await memory.createThread({ threadId: 'root', resourceId: 'r' });
      const row = waiting('b', ['x']);
      row.content.parts[1] = {
        type: 'tool-invocation',
        toolInvocation: { state: 'result', toolCallId: 'x', toolName: 'ask', args: {}, result: 'done' },
      };
      await memory.saveMessages({ messages: [message('a', 'root', 'r'), row] });
      const child = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'b' });
      expect(child.branch.branchPointMessageId).toBe('b');
      expect(child.copiedMessageIds).toBeUndefined();
    });

    it('continues on the child without the parent approval or tool', async () => {
      const { memory } = context;
      await memory.createThread({ threadId: 'root', resourceId: 'r' });
      await memory.saveMessages({ messages: [message('a', 'root', 'r'), waiting('b', ['parent-call'])] });
      const child = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'b' });
      const prompts: string[] = [];
      const model = new MockLanguageModelV2({
        doStream: async ({ prompt }) => {
          prompts.push(JSON.stringify(prompt));
          return {
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: 'Ready' },
              { type: 'text-end', id: 't' },
              { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
            ]),
          };
        },
      });
      const agent = new Agent({ id: 'child', name: 'Child', instructions: 'Continue.', memory, model });
      const stream = await agent.stream('Next', {
        memory: { thread: child.thread.id, resource: 'r', options: { lastMessages: 10 } },
      });
      await stream.consumeStream();
      expect(await stream.text).toBe('Ready');
      expect(prompts.join('')).not.toContain('parent-call');
      const { messages } = await memory.recall({ threadId: child.thread.id, resourceId: 'r', perPage: false });
      expect(JSON.stringify(messages)).not.toContain('parent-call');
    });

    it('copies the ordered tail through a later fork, retaining finished calls but no waits', async () => {
      const { memory } = context;
      await memory.createThread({ threadId: 'root', resourceId: 'r' });
      const mixed = waiting('b', ['x', 'y']);
      mixed.content.parts.push({
        type: 'tool-invocation',
        toolInvocation: { state: 'result', toolCallId: 'done', toolName: 'lookup', args: {}, result: 'kept' },
      });
      const empty = waiting('c', ['z']);
      empty.content.parts.shift();
      await memory.saveMessages({
        messages: [message('a', 'root', 'r'), mixed, empty, ...['d', 'e', 'f'].map(id => message(id, 'root', 'r'))],
      });
      const before = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'a' });
      expect(before).not.toHaveProperty('copiedMessageIds');
      const child = await memory.branchThread({ threadId: 'root', branchPointMessageId: 'e' });
      expect(child.branch.branchPointMessageId).toBe('a');
      const ids = child.copiedMessageIds!;
      expect(Object.keys(ids).sort()).toEqual(['b', 'd', 'e']);
      const nested = await memory.branchThread({ threadId: child.thread.id, branchPointMessageId: ids.e! });
      for (const threadId of [child.thread.id, nested.thread.id]) {
        const { messages } = await memory.recall({
          threadId,
          resourceId: 'r',
          perPage: false,
          orderBy: { field: 'createdAt', direction: 'ASC' },
        });
        expect(messages.map(m => m.id)).toEqual(['a', ids.b, ids.d, ids.e]);
        expect(messages[1]!.content.parts).toMatchObject([{ text: 'b' }, { toolInvocation: { result: 'kept' } }]);
        expect(JSON.stringify(messages)).not.toContain('parent-run');
      }
    });

    it('refuses a waiting first message without a shareable predecessor', async () => {
      await context.memory.createThread({ threadId: 'root', resourceId: 'r' });
      await context.memory.saveMessages({ messages: [waiting('a', ['x'])] });
      await expect(context.memory.branchThread({ threadId: 'root', branchPointMessageId: 'a' })).rejects.toThrow(
        /before the first waiting tool call/,
      );
    });

    it('resolves an oversized equal-timestamp cohort without parent or sibling leakage', async () => {
      const resourceId = `branch-contract-${name}`;
      const tied = Array.from({ length: 150 }, (_, index) =>
        message(`root-${String(index).padStart(3, '0')}`, 'root', resourceId),
      );
      await context.memory.createThread({ threadId: 'root', resourceId });
      await context.memory.saveMessages({ messages: tied });

      const branch = await context.memory.branchThread({
        threadId: 'root',
        branchPointMessageId: 'root-120',
      });
      const sibling = await context.memory.branchThread({
        threadId: 'root',
        branchPointMessageId: 'root-030',
      });
      await context.memory.saveMessages({
        messages: [
          message('parent-post-fork-sentinel', 'root', resourceId, 1),
          message('branch-tail', branch.thread.id, resourceId, 2),
          message('sibling-tail-sentinel', sibling.thread.id, resourceId, 3),
        ],
      });

      const recalled = await context.memory.recall({
        threadId: branch.thread.id,
        resourceId,
        perPage: 10,
        orderBy: { field: 'createdAt', direction: 'DESC' },
      });
      const ids = recalled.messages.map(item => item.id);

      expect(ids).toEqual([
        'root-120',
        'root-119',
        'root-118',
        'root-117',
        'root-116',
        'root-115',
        'root-114',
        'root-113',
        'root-112',
        'branch-tail',
      ]);
      expect(ids).not.toContain('parent-post-fork-sentinel');
      expect(ids).not.toContain('sibling-tail-sentinel');
    });

    it('finds and paginates more than one adapter page of direct branches sharing a tied fork', async () => {
      const resourceId = `branch-scan-${name}`;
      await context.memory.createThread({ threadId: 'root', resourceId });
      await context.memory.saveMessages({ messages: [message('fork', 'root', resourceId)] });

      for (let index = 0; index < 105; index += 1) {
        await context.memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
      }

      const firstPage = await context.memory.listBranches({ threadId: 'root', page: 0, perPage: 100 });
      const secondPage = await context.memory.listBranches({ threadId: 'root', page: 1, perPage: 100 });
      const allBranches = await context.memory.listBranches({ threadId: 'root', perPage: false });

      expect(firstPage).toMatchObject({ total: 105, hasMore: true });
      expect(firstPage.branches).toHaveLength(100);
      expect(secondPage).toMatchObject({ total: 105, hasMore: false });
      expect(secondPage.branches).toHaveLength(5);
      expect(allBranches.branches).toHaveLength(105);
      expect(new Set(allBranches.branches.map(branch => branch.thread.id))).toHaveLength(105);
      expect(allBranches.branches.every(branch => branch.branch.branchPointMessageId === 'fork')).toBe(true);
    });

    describe('thread lists with a pending branch', () => {
      let store: MemoryStorage;
      let rowsPerRead: number[];
      let afterPendingRead: (() => Promise<void>) | undefined;

      async function setBranchState(threadId: string, state: 'pending' | 'ready') {
        const raw = (await store.getThreadById({ threadId }))!;
        const metadata = raw.metadata!;
        await store.updateThread({
          id: threadId,
          title: raw.title ?? '',
          metadata: {
            ...metadata,
            [MASTRA_THREAD_BRANCH_METADATA_KEY]: {
              ...(metadata[MASTRA_THREAD_BRANCH_METADATA_KEY] as object),
              state,
            },
            [MASTRA_THREAD_BRANCH_STATE_METADATA_KEY]: state,
          },
        });
      }

      async function savePlainThread(id: string, resourceId: string, createdAt: Date) {
        await store.saveThread({
          thread: { id, resourceId, title: id, createdAt, updatedAt: createdAt, metadata: {} },
        });
      }

      beforeEach(async () => {
        store = (await context.memory.storage.getStore('memory'))!;
        rowsPerRead = [];
        afterPendingRead = undefined;
        const listThreads = store.listThreads.bind(store);
        vi.spyOn(store, 'listThreads').mockImplementation(async input => {
          const result = await listThreads(input);
          rowsPerRead.push(result.threads.length);
          const hook = afterPendingRead;
          if (hook && input.filter?.metadata?.[MASTRA_THREAD_BRANCH_STATE_METADATA_KEY] === 'pending') {
            afterPendingRead = undefined;
            await hook();
          }
          return result;
        });
      });

      afterEach(() => {
        vi.restoreAllMocks();
      });

      it('reads a deep page with a bounded number of store rows', async () => {
        const resourceId = `pending-deep-${name}`;
        await context.memory.createThread({ threadId: 'root', resourceId });
        await context.memory.saveMessages({ messages: [message('fork', 'root', resourceId)] });
        for (let index = 0; index < 60; index += 1) {
          await savePlainThread(`plain-${index}`, resourceId, new Date(baseTime.getTime() + index));
        }
        const pending = [];
        for (let index = 0; index < 2; index += 1) {
          pending.push(await context.memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' }));
        }
        for (const branch of pending) await setBranchState(branch.thread.id, 'pending');
        const visible = (await context.memory.listThreads({ filter: { resourceId }, perPage: false })).threads;
        expect(visible).toHaveLength(61);
        rowsPerRead.length = 0;

        const page = await context.memory.listThreads({ filter: { resourceId }, page: 10, perPage: 5 });

        expect(page.threads.map(thread => thread.id)).toEqual(visible.slice(50, 55).map(thread => thread.id));
        expect(page).toMatchObject({ total: 61, hasMore: true });
        // Page 10 starts at row 50; the store reads stay near one page plus the two hidden rows.
        expect(Math.max(...rowsPerRead)).toBeLessThanOrEqual(2 * (5 + 2));
      });

      it('keeps hasMore while a pending branch turns ready during the listing', async () => {
        const resourceId = `pending-ready-${name}`;
        const orderBy = { field: 'createdAt', direction: 'ASC' } as const;
        for (let index = 0; index < 6; index += 1) {
          await savePlainThread(`early-${index}`, resourceId, new Date(baseTime.getTime() + index));
        }
        await context.memory.createThread({ threadId: 'root', resourceId });
        await context.memory.saveMessages({ messages: [message('fork', 'root', resourceId)] });
        const branch = await context.memory.branchThread({ threadId: 'root', branchPointMessageId: 'fork' });
        for (let index = 0; index < 3; index += 1) {
          await savePlainThread(`late-${index}`, resourceId, new Date(Date.now() + 60_000 + index));
        }
        await setBranchState(branch.thread.id, 'pending');

        const first = await context.memory.listThreads({ filter: { resourceId }, orderBy, page: 0, perPage: 5 });
        afterPendingRead = () => setBranchState(branch.thread.id, 'ready');
        const second = await context.memory.listThreads({ filter: { resourceId }, orderBy, page: 1, perPage: 5 });
        expect(afterPendingRead).toBeUndefined();
        const third = await context.memory.listThreads({ filter: { resourceId }, orderBy, page: 2, perPage: 5 });

        const all = (await context.memory.listThreads({ filter: { resourceId }, orderBy, perPage: false })).threads;
        expect(all).toHaveLength(11);
        expect([first, second, third].flatMap(page => page.threads.map(thread => thread.id))).toEqual(
          all.map(thread => thread.id),
        );
        expect(second).toMatchObject({ total: 11, hasMore: true });
        expect(third).toMatchObject({ total: 11, hasMore: false });
      });
    });
  });
}
