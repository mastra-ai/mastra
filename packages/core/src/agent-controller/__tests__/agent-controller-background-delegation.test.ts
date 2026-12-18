import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';

import { Agent } from '../../agent';
import { AgentController } from '../../agent-controller';
import { MockMemory } from '../../memory/mock';
import { MockStore } from '../../storage';
import { MastraLanguageModelV2Mock } from '../../test-utils/llm-mock';
import { askUserTool } from '../../tools/builtin/ask-user';
import { createMockWorkspace } from '../test-utils';

vi.setConfig({ testTimeout: 30_000 });

type TimelineEntry = { event: string; atMs: number };

function textStream(text: string) {
  return convertArrayToReadableStream([
    { type: 'stream-start' as const, warnings: [] },
    { type: 'text-start' as const, id: 'text' },
    { type: 'text-delta' as const, id: 'text', delta: text },
    { type: 'text-end' as const, id: 'text' },
    {
      type: 'finish' as const,
      finishReason: 'stop' as const,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    },
  ]);
}

describe('AgentController native background delegation', () => {
  it('runs siblings in parallel, resumes the same child, and aggregates both results through memory', async () => {
    const storage = new MockStore();
    const startedAt = Date.now();
    const timeline: TimelineEntry[] = [];
    const mark = (event: string) => {
      const entry = { event, atMs: Date.now() - startedAt };
      timeline.push(entry);
      console.info(`[background-delegation +${entry.atMs}ms] ${event}`);
    };

    let addressModelCalls = 0;
    let releaseInventory!: () => void;
    const inventoryGate = new Promise<void>(resolve => {
      releaseInventory = resolve;
    });
    const address = new Agent({
      id: 'address-check',
      name: 'Address check',
      description: 'Checks an order delivery address.',
      instructions: 'Ask for a postcode, then validate the address.',
      tools: { ask_user: askUserTool },
      model: new MockLanguageModelV2({
        doStream: async ({ prompt }) => {
          addressModelCalls++;
          if (addressModelCalls === 1) {
            mark('address child requested postcode');
            return {
              stream: convertArrayToReadableStream([
                { type: 'stream-start', warnings: [] },
                {
                  type: 'tool-call',
                  toolCallId: 'postcode-question',
                  toolName: 'ask_user',
                  input: JSON.stringify({ question: 'What is the delivery postcode?' }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                },
              ]),
            };
          }
          const visibleContext = JSON.stringify(prompt);
          expect(visibleContext).toContain('SW1A 1AA');
          mark('address child completed');
          return { stream: textStream(`Address valid for ${visibleContext.match(/SW1A 1AA/)![0]}.`) };
        },
      }),
    });

    const inventory = new Agent({
      id: 'inventory-check',
      name: 'Inventory check',
      description: 'Checks inventory for an order.',
      instructions: 'Check inventory.',
      model: new MockLanguageModelV2({
        doStream: async () => {
          mark('inventory child started');
          await inventoryGate;
          mark('inventory child completed');
          return { stream: textStream('Inventory reserved.') };
        },
      }),
    });

    let supervisorCalls = 0;
    let parentFinalReplies = 0;
    const supervisor = new Agent({
      id: 'order-supervisor',
      name: 'Order supervisor',
      instructions: 'Delegate address and inventory checks in parallel. Reply only when both finish.',
      agents: { address, inventory },
      backgroundTasks: { tools: { address: { enabled: true }, inventory: { enabled: true } } },
      memory: new MockMemory({ storage }),
      model: new MockLanguageModelV2({
        doStream: async ({ prompt }) => {
          supervisorCalls++;
          const visibleContext = JSON.stringify(prompt);
          if (supervisorCalls === 1) {
            mark('parent delegated both checks');
            return {
              stream: convertArrayToReadableStream([
                { type: 'stream-start', warnings: [] },
                {
                  type: 'tool-call',
                  toolCallId: 'address-delegation',
                  toolName: 'agent-address',
                  input: JSON.stringify({ prompt: 'Validate the delivery address for order 123.' }),
                },
                {
                  type: 'tool-call',
                  toolCallId: 'inventory-delegation',
                  toolName: 'agent-inventory',
                  input: JSON.stringify({ prompt: 'Reserve inventory for order 123.' }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                },
              ]),
            };
          }
          if (!visibleContext.includes('Address valid') || !visibleContext.includes('Inventory reserved')) {
            mark('parent continuation observed incomplete child results and stayed silent');
            return { stream: textStream('') };
          }
          parentFinalReplies++;
          mark('parent produced final reply');
          return { stream: textStream('Order confirmed: address valid and inventory reserved.') };
        },
      }),
    });

    const controller = new AgentController({
      id: 'background-delegation-controller',
      workspace: createMockWorkspace(),
      storage,
      backgroundTasks: {
        enabled: true,
        globalConcurrency: 2,
        perAgentConcurrency: 2,
        recoverStaleTasksOnStart: false,
      },
      modes: [{ id: 'default', name: 'Default', default: true, agent: supervisor }],
      initialState: { yolo: true } as any,
    });

    let parentRunResolved = false;
    let parentRunError: unknown;
    let parentRun: Promise<void> | undefined;

    try {
      await controller.init();
      const session = await controller.createSession({ id: 'order-session', ownerId: 'customer' });
      await session.thread.create();

      const events: any[] = [];
      session.subscribe(event => {
        events.push(structuredClone(event));
      });

      parentRun = session
        .sendMessage({
          content: 'Process order 123.',
          untilIdle: { maxIdleMs: 20_000 },
        })
        .then(
          () => {
            parentRunResolved = true;
          },
          error => {
            parentRunError = error;
          },
        );

      const manager = controller.getMastra()!.backgroundTaskManager!;
      await vi.waitFor(
        async () => {
          expect(parentRunError).toBeUndefined();
          const { tasks } = await manager.listTasks({});
          expect(tasks).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ toolName: 'agent-address', status: 'suspended' }),
              expect.objectContaining({ toolName: 'agent-inventory', status: 'running' }),
            ]),
          );
          expect(timeline.some(entry => entry.event === 'inventory child started')).toBe(true);
        },
        { timeout: 10_000 },
      );
      expect(parentFinalReplies).toBe(0);

      releaseInventory();
      await vi.waitFor(
        async () => {
          expect(parentRunError).toBeUndefined();
          const { tasks } = await manager.listTasks({});
          expect(tasks).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ toolName: 'agent-address', status: 'suspended' }),
              expect.objectContaining({ toolName: 'agent-inventory', status: 'completed' }),
            ]),
          );
        },
        { timeout: 10_000 },
      );

      const persistedBeforeResume = await session.thread.listMessages({ threadId: session.thread.requireId() });
      const visibleRepliesBeforeResume = persistedBeforeResume.filter(
        message =>
          message.role === 'assistant' &&
          message.content.parts.some(part => part.type === 'text' && part.text.trim().length > 0),
      );
      expect(visibleRepliesBeforeResume).toHaveLength(0);

      mark('both child states observed; waiting 5 seconds before answering');
      await new Promise(resolve => setTimeout(resolve, 5_000));

      const tasksBeforeResume = (await manager.listTasks({})).tasks;
      const addressTask = tasksBeforeResume.find(task => task.toolName === 'agent-address');
      const inventoryTask = tasksBeforeResume.find(task => task.toolName === 'agent-inventory');
      expect(addressTask).toMatchObject({ status: 'suspended', suspendedAt: expect.any(Date) });
      expect(inventoryTask).toMatchObject({ status: 'completed' });
      expect(parentFinalReplies).toBe(0);
      await parentRun;
      expect(parentRunError).toBeUndefined();
      expect(parentRunResolved).toBe(true);

      mark('postcode supplied to the suspended address child');
      await manager.resume(addressTask!.id, 'SW1A 1AA', { suspendedAt: addressTask!.suspendedAt });
      await vi.waitFor(
        async () => {
          const resumedTask = await manager.getTask(addressTask!.id);
          expect(resumedTask).toMatchObject({ status: 'completed' });

          const persisted = await session.thread.listMessages({ threadId: session.thread.requireId() });
          const savedReplies = persisted.filter(
            message =>
              message.role === 'assistant' &&
              message.content.parts.some(
                part => part.type === 'text' && part.text === 'Order confirmed: address valid and inventory reserved.',
              ),
          );
          const deliveredReplies = events
            .filter(event => event.type === 'message_end')
            .filter(event => savedReplies.some(message => message.id === event.id));
          expect(savedReplies).toHaveLength(1);
          expect(deliveredReplies).toHaveLength(1);
        },
        { timeout: 10_000 },
      );

      const persisted = await session.thread.listMessages({ threadId: session.thread.requireId() });
      const persistedContext = JSON.stringify(persisted);
      expect(persistedContext).toContain('Address valid for SW1A 1AA.');
      expect(persistedContext).toContain('Inventory reserved.');

      expect(timeline.find(entry => entry.event === 'inventory child completed')!.atMs).toBeLessThan(
        timeline.find(entry => entry.event === 'postcode supplied to the suspended address child')!.atMs,
      );
      expect(timeline.find(entry => entry.event === 'address child completed')!.atMs).toBeGreaterThan(
        timeline.find(entry => entry.event === 'postcode supplied to the suspended address child')!.atMs,
      );
    } finally {
      releaseInventory();
      await parentRun;
      await controller.getMastra()?.backgroundTaskManager?.shutdown();
      await controller.getMastra()?.stopWorkers();
    }
  });
});

describe('AgentController foreground delegation', () => {
  it('keeps a sibling running while one child suspends, then resumes the exact child and joins both results', async () => {
    const storage = new MockStore();
    let addressModelCalls = 0;
    let inventoryStarted = false;
    let inventoryCompleted = false;
    let releaseInventory!: () => void;
    const inventoryGate = new Promise<void>(resolve => {
      releaseInventory = resolve;
    });

    const address = new Agent({
      id: 'foreground-address-check',
      name: 'Address check',
      description: 'Checks an order delivery address.',
      instructions: 'Ask for a postcode, then validate the address.',
      tools: { ask_user: askUserTool },
      model: new MastraLanguageModelV2Mock({
        provider: 'mock',
        modelId: 'foreground-address',
        doStream: async ({ prompt }) => {
          addressModelCalls++;
          if (addressModelCalls === 1) {
            return {
              stream: convertArrayToReadableStream([
                { type: 'stream-start', warnings: [] },
                {
                  type: 'tool-call',
                  toolCallId: 'foreground-postcode-question',
                  toolName: 'ask_user',
                  input: JSON.stringify({ question: 'What is the delivery postcode?' }),
                  providerExecuted: false,
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                },
              ]),
            };
          }
          const visibleContext = JSON.stringify(prompt);
          expect(visibleContext).toContain('SW1A 1AA');
          return { stream: textStream(`Address valid for ${visibleContext.match(/SW1A 1AA/)![0]}.`) };
        },
      }),
    });

    const inventory = new Agent({
      id: 'foreground-inventory-check',
      name: 'Inventory check',
      description: 'Checks inventory for an order.',
      instructions: 'Check inventory.',
      model: new MastraLanguageModelV2Mock({
        provider: 'mock',
        modelId: 'foreground-inventory',
        doStream: async () => {
          inventoryStarted = true;
          await inventoryGate;
          inventoryCompleted = true;
          return { stream: textStream('Inventory reserved.') };
        },
      }),
    });

    let supervisorCalls = 0;
    const supervisor = new Agent({
      id: 'foreground-order-supervisor',
      name: 'Order supervisor',
      instructions: 'Delegate address and inventory checks in parallel. Reply only when both finish.',
      agents: { address, inventory },
      memory: new MockMemory({ storage }),
      model: new MastraLanguageModelV2Mock({
        provider: 'mock',
        modelId: 'foreground-supervisor',
        doStream: async ({ prompt }) => {
          supervisorCalls++;
          if (supervisorCalls === 1) {
            return {
              stream: convertArrayToReadableStream([
                { type: 'stream-start', warnings: [] },
                {
                  type: 'tool-call',
                  toolCallId: 'foreground-address-delegation',
                  toolName: 'agent-address',
                  input: JSON.stringify({ prompt: 'Validate the delivery address for order 123.' }),
                  providerExecuted: false,
                },
                {
                  type: 'tool-call',
                  toolCallId: 'foreground-inventory-delegation',
                  toolName: 'agent-inventory',
                  input: JSON.stringify({ prompt: 'Reserve inventory for order 123.' }),
                  providerExecuted: false,
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                },
              ]),
            };
          }

          const visibleContext = JSON.stringify(prompt);
          if (!visibleContext.includes('Address valid') || !visibleContext.includes('Inventory reserved')) {
            return { stream: textStream('') };
          }
          return { stream: textStream('Order confirmed: address valid and inventory reserved.') };
        },
      }),
    });

    const controller = new AgentController({
      id: 'foreground-delegation-controller',
      storage,
      modes: [{ id: 'default', name: 'Default', default: true, agent: supervisor }],
      initialState: { yolo: true } as any,
    });

    try {
      await controller.init();
      const session = await controller.createSession({ id: 'foreground-order-session', ownerId: 'customer' });
      await session.thread.create();

      let suspension: { toolCallId?: string } | undefined;
      const events: any[] = [];
      session.subscribe((event: any) => {
        events.push(structuredClone(event));
        if (event.type === 'tool_suspended') suspension = event;
      });

      await session.sendMessage({ content: 'Process order 123.' });
      await vi.waitFor(() => expect(suspension?.toolCallId).toBeDefined(), { timeout: 2_000 });
      expect(inventoryStarted).toBe(true);
      expect(inventoryCompleted).toBe(false);

      const persistedBeforeResume = await session.thread.listMessages({ threadId: session.thread.requireId() });
      const visibleRepliesBeforeResume = persistedBeforeResume.filter(
        message =>
          message.role === 'assistant' &&
          message.content.parts.some(part => part.type === 'text' && part.text.trim().length > 0),
      );
      expect(visibleRepliesBeforeResume).toHaveLength(0);

      releaseInventory();
      await vi.waitFor(() => expect(inventoryCompleted).toBe(true), { timeout: 2_000 });
      expect(addressModelCalls).toBe(1);

      const addressOfSuspension = session.suspensions.resolveAddress({ toolCallId: suspension!.toolCallId! });
      expect(addressOfSuspension).toBeDefined();
      await session.respondToToolSuspension({ address: addressOfSuspension!, resumeData: 'SW1A 1AA' });

      expect(addressModelCalls).toBe(2);

      await vi.waitFor(
        async () => {
          const persisted = await session.thread.listMessages({ threadId: session.thread.requireId() });
          const savedReplies = persisted.filter(
            message =>
              message.role === 'assistant' &&
              message.content.parts.some(
                part => part.type === 'text' && part.text === 'Order confirmed: address valid and inventory reserved.',
              ),
          );
          const deliveredReplies = events
            .filter(event => event.type === 'message_end')
            .filter(event => savedReplies.some(message => message.id === event.id));
          expect(savedReplies).toHaveLength(1);
          expect(deliveredReplies).toHaveLength(1);
        },
        { timeout: 2_000 },
      );

      const persisted = await session.thread.listMessages({ threadId: session.thread.requireId() });
      expect(JSON.stringify(persisted)).toContain('Address valid for SW1A 1AA.');
      expect(JSON.stringify(persisted)).toContain('Inventory reserved.');
    } finally {
      releaseInventory();
      await controller.getMastra()?.stopWorkers();
    }
  });
});
