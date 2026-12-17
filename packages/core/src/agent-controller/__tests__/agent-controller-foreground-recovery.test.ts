import { convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';

import { Agent } from '../../agent';
import { LeasePubSub } from '../../agent/__tests__/thread-stream-test-utils';
import { globalRunRegistry } from '../../agent/durable';
import { agentThreadStreamRuntime } from '../../agent/thread-stream-runtime';
import { AgentController } from '../../agent-controller';
import { MockMemory } from '../../memory/mock';
import { MockStore } from '../../storage';
import { MastraLanguageModelV2Mock } from '../../test-utils/llm-mock';
import { askUserTool } from '../../tools/builtin/ask-user';

vi.setConfig({ testTimeout: 30_000 });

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

describe('AgentController foreground delegation recovery', () => {
  it('recovers a suspended delegated child after controller restart and joins its completed sibling', async () => {
    const storage = new MockStore();
    let pubsub = new LeasePubSub();
    pubsub.retain = true;
    let addressModelCalls = 0;
    let supervisorCalls = 0;
    let inventoryCalls = 0;
    let inventoryFinished = false;

    const createController = async () => {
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
            return { stream: textStream('Address valid for SW1A 1AA.') };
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
            inventoryCalls++;
            return {
              stream: textStream('Inventory reserved.').pipeThrough(
                new TransformStream({
                  flush() {
                    inventoryFinished = true;
                  },
                }),
              ),
            };
          },
        }),
      });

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
        pubsub,
        modes: [{ id: 'default', name: 'Default', default: true, agent: supervisor }],
        initialState: { yolo: true } as any,
      });
      await controller.init();
      return { controller, supervisor };
    };

    let fixture = await createController();
    let controller = fixture.controller;
    let session = await controller.createSession({
      id: 'foreground-order-session',
      ownerId: 'customer',
      resourceId: 'customer',
      createInitialThread: false,
    });
    await session.thread.create({ id: 'foreground-order-thread' });

    let suspendedToolCallId: string | undefined;
    session.subscribe(event => {
      if (event.type === 'tool_suspended') suspendedToolCallId = event.toolCallId;
    });

    await session.sendMessage({ content: 'Process order 123.' });
    await vi.waitFor(() => expect(suspendedToolCallId).toBeDefined());
    await vi.waitFor(() => expect(inventoryFinished).toBe(true));
    expect(inventoryCalls).toBe(1);
    expect(supervisorCalls).toBe(1);

    const address = session.suspensions.resolveAddress({ toolCallId: suspendedToolCallId! });
    expect(address).toBeDefined();
    await vi.waitFor(async () =>
      expect(
        (await fixture.supervisor.listSuspendedRuns({ threadId: address!.threadId, resourceId: address!.resourceId }))
          .total,
      ).toBe(1),
    );

    await session.thread.detachFromCurrent();
    pubsub = pubsub.restart();
    agentThreadStreamRuntime.resetForTests();
    globalRunRegistry.clear();

    fixture = await createController();
    controller = fixture.controller;
    session = await controller.createSession({
      id: 'foreground-order-session-restarted',
      ownerId: 'customer',
      resourceId: 'customer',
      createInitialThread: false,
    });
    await session.thread.switch({ threadId: 'foreground-order-thread' });
    await vi.waitFor(() => expect(session.suspensions.has(address!)).toBe(true));
    const events: Array<{ type: string; id?: string }> = [];
    session.subscribe(event => {
      events.push(event);
    });

    await session.respondToToolSuspension({ address: address!, resumeData: 'SW1A 1AA' });

    await vi.waitFor(async () => {
      const persisted = await session.thread.listMessages({ threadId: 'foreground-order-thread' });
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
      expect(JSON.stringify(persisted)).toContain('Address valid for SW1A 1AA.');
      expect(JSON.stringify(persisted)).toContain('Inventory reserved.');
    });

    expect(inventoryCalls).toBe(1);
    expect(supervisorCalls).toBe(2);
    expect(addressModelCalls).toBe(2);
    await controller.getMastra()?.stopWorkers();
  });

  it('stops the parent and delegated children without allowing a later final reply', async () => {
    const storage = new MockStore();
    let pubsub = new LeasePubSub();
    pubsub.retain = true;
    let inventoryStarted = false;
    let inventoryAborted = false;
    let addressModelCalls = 0;
    let supervisorCalls = 0;

    const address = new Agent({
      id: 'stopped-address-check',
      name: 'Address check',
      description: 'Checks an order delivery address.',
      instructions: 'Ask for a postcode, then validate the address.',
      tools: { ask_user: askUserTool },
      model: new MastraLanguageModelV2Mock({
        provider: 'mock',
        modelId: 'stopped-address',
        doStream: async () => {
          addressModelCalls++;
          return {
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              {
                type: 'tool-call',
                toolCallId: 'stopped-postcode-question',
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
        },
      }),
    });

    const inventory = new Agent({
      id: 'stopped-inventory-check',
      name: 'Inventory check',
      description: 'Checks inventory for an order.',
      instructions: 'Check inventory.',
      model: new MastraLanguageModelV2Mock({
        provider: 'mock',
        modelId: 'stopped-inventory',
        doStream: async ({ abortSignal }) => {
          inventoryStarted = true;
          await new Promise<void>(resolve => {
            if (abortSignal?.aborted) {
              inventoryAborted = true;
              resolve();
              return;
            }
            abortSignal?.addEventListener(
              'abort',
              () => {
                inventoryAborted = true;
                resolve();
              },
              { once: true },
            );
          });
          return { stream: textStream('Inventory reserved after Stop.') };
        },
      }),
    });

    const supervisor = new Agent({
      id: 'stopped-order-supervisor',
      name: 'Order supervisor',
      instructions: 'Delegate address and inventory checks in parallel. Reply only when both finish.',
      agents: { address, inventory },
      memory: new MockMemory({ storage }),
      model: new MastraLanguageModelV2Mock({
        provider: 'mock',
        modelId: 'stopped-supervisor',
        doStream: async () => {
          supervisorCalls++;
          if (supervisorCalls === 1) {
            return {
              stream: convertArrayToReadableStream([
                { type: 'stream-start', warnings: [] },
                {
                  type: 'tool-call',
                  toolCallId: 'stopped-address-delegation',
                  toolName: 'agent-address',
                  input: JSON.stringify({ prompt: 'Validate the delivery address for order 123.' }),
                  providerExecuted: false,
                },
                {
                  type: 'tool-call',
                  toolCallId: 'stopped-inventory-delegation',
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
          return { stream: textStream('Order confirmed after Stop.') };
        },
      }),
    });

    const createController = async () => {
      const controller = new AgentController({
        id: 'stopped-delegation-controller',
        storage,
        pubsub,
        modes: [{ id: 'default', name: 'Default', default: true, agent: supervisor }],
        initialState: { yolo: true } as any,
      });
      await controller.init();
      return controller;
    };

    let controller = await createController();

    try {
      let session = await controller.createSession({
        id: 'stopped-order-session',
        ownerId: 'customer',
        resourceId: 'customer',
        createInitialThread: false,
      });
      await session.thread.create({ id: 'stopped-order-thread' });

      let suspendedToolCallId: string | undefined;
      session.subscribe(event => {
        if (event.type === 'tool_suspended') suspendedToolCallId = event.toolCallId;
      });

      await session.sendMessage({ content: 'Process order 123.' });
      await vi.waitFor(() => expect(suspendedToolCallId).toBeDefined());
      expect(inventoryStarted).toBe(true);

      const suspension = session.suspensions.resolveAddress({ toolCallId: suspendedToolCallId! });
      expect(suspension).toBeDefined();

      await session.abort();
      await session.abortSettled({ untilIdle: true });
      await vi.waitFor(() => expect(inventoryAborted).toBe(true));
      expect(session.suspensions.has(suspension!)).toBe(false);
      await session.respondToToolSuspension({ address: suspension!, resumeData: 'SW1A 1AA' });
      expect(addressModelCalls).toBe(1);

      await session.thread.detachFromCurrent();
      pubsub = pubsub.restart();
      agentThreadStreamRuntime.resetForTests();
      globalRunRegistry.clear();
      await controller.destroy();

      controller = await createController();
      session = await controller.createSession({
        id: 'stopped-order-session-restarted',
        ownerId: 'customer',
        resourceId: 'customer',
        createInitialThread: false,
      });
      await session.thread.switch({ threadId: 'stopped-order-thread' });
      expect(session.suspensions.has(suspension!)).toBe(false);
      await session.respondToToolSuspension({ address: suspension!, resumeData: 'SW1A 1AA' });
      expect(addressModelCalls).toBe(1);

      const persisted = await session.thread.listMessages({ threadId: 'stopped-order-thread' });
      expect(JSON.stringify(persisted)).not.toContain('Order confirmed after Stop.');
      expect(supervisorCalls).toBe(1);
    } finally {
      await controller.getMastra()?.stopWorkers();
    }
  });
});
