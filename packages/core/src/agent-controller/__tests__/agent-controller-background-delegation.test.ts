import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';

import { Agent } from '../../agent';
import { AgentController } from '../../agent-controller';
import { MockMemory } from '../../memory/mock';
import { MockStore } from '../../storage';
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
    const address = new Agent({
      id: 'address-check',
      name: 'Address check',
      description: 'Checks an order delivery address.',
      instructions: 'Ask for a postcode, then validate the address.',
      tools: { ask_user: askUserTool },
      model: new MockLanguageModelV2({
        doStream: async () => {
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
          mark('address child completed');
          return { stream: textStream('Address valid for SW1A 1AA.') };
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
          await new Promise(resolve => setTimeout(resolve, 2_000));
          mark('inventory child completed');
          return { stream: textStream('Inventory reserved.') };
        },
      }),
    });

    let supervisorCalls = 0;
    let parentFinalReplies = 0;
    const supervisorPrompts: string[] = [];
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
          supervisorPrompts.push(visibleContext);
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

    try {
      await controller.init();
      const session = await controller.createSession({ id: 'order-session', ownerId: 'customer' });
      await session.thread.create();

      let parentRunResolved = false;
      const parentRun = session
        .sendMessage({
          content: 'Process order 123.',
          untilIdle: { maxIdleMs: 20_000 },
        })
        .then(() => {
          parentRunResolved = true;
        });

      const manager = controller.getMastra()!.backgroundTaskManager!;
      await vi.waitFor(
        async () => {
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

      mark('both child states observed; waiting 5 seconds before answering');
      await new Promise(resolve => setTimeout(resolve, 5_000));

      const tasksBeforeResume = (await manager.listTasks({})).tasks;
      const addressTask = tasksBeforeResume.find(task => task.toolName === 'agent-address');
      const inventoryTask = tasksBeforeResume.find(task => task.toolName === 'agent-inventory');
      expect(addressTask).toMatchObject({ status: 'suspended' });
      expect(inventoryTask).toMatchObject({ status: 'completed' });
      expect(parentFinalReplies).toBe(0);
      await parentRun;
      expect(parentRunResolved).toBe(true);

      mark('postcode supplied to the suspended address child');
      await manager.resume(addressTask!.id, 'SW1A 1AA', { suspendedAt: addressTask!.suspendedAt });
      await vi.waitFor(
        async () => {
          const resumedTask = await manager.getTask(addressTask!.id);
          expect(resumedTask).toMatchObject({ status: 'completed' });
          expect(addressModelCalls).toBe(2);
          expect(supervisorCalls).toBeGreaterThanOrEqual(4);
        },
        { timeout: 10_000 },
      );

      expect(parentFinalReplies).toBe(1);
      expect(supervisorPrompts.at(-1)).toContain('Address valid for SW1A 1AA.');
      expect(supervisorPrompts.at(-1)).toContain('Inventory reserved.');
      expect(timeline.find(entry => entry.event === 'inventory child completed')!.atMs).toBeLessThan(
        timeline.find(entry => entry.event === 'postcode supplied to the suspended address child')!.atMs,
      );
      expect(timeline.find(entry => entry.event === 'address child completed')!.atMs).toBeGreaterThan(
        timeline.find(entry => entry.event === 'postcode supplied to the suspended address child')!.atMs,
      );
    } finally {
      await controller.getMastra()?.backgroundTaskManager?.shutdown();
      await controller.getMastra()?.stopWorkers();
    }
  });
});
