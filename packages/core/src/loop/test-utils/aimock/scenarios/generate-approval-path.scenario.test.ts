/**
 * @file Generate() approval path scenario test
 * @description Tests the non-streaming approval methods (approveToolCallGenerate, declineToolCallGenerate)
 *              using shared Mastra storage across multiple agent.generate() calls.
 */

import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { createSharedAgent, describeForAllEngines, useLoopScenarioAimock } from '../aimock-scenario';
import { createTool } from '../../../../tools';
import { MockMemory } from '../../../../memory';

describeForAllEngines('Generate() approval decisions', engine => {
  const getMock = useLoopScenarioAimock();

  it.each(['approve', 'decline'] as const)('%s preserves tool side effects and the model response', async decision => {
    const llm = getMock();
    const transfers: number[] = [];
    llm.on(
      { endpoint: 'chat', sequenceIndex: 0 },
      { toolCalls: [{ id: 'transfer-approval', name: 'transfer', arguments: { amount: 42 } }] },
    );
    llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'Decision recorded.' });

    const { agent } = await createSharedAgent(llm, {
      engine,
      memory: new MockMemory(),
      tools: {
        transfer: createTool({
          id: 'transfer',
          description: 'Transfer money after approval.',
          inputSchema: z.object({ amount: z.number() }),
          requireApproval: true,
          execute: async ({ amount }) => {
            transfers.push(amount);
            return { transferred: amount };
          },
        }),
      },
    });
    const opening = await agent.generate('Transfer 42.', { maxSteps: 5 });
    expect(opening.finishReason).toBe('suspended');
    expect(transfers).toEqual([]);

    const options = { runId: opening.runId!, toolCallId: opening.suspendPayload!.toolCallId, maxSteps: 5 };
    const result =
      decision === 'approve'
        ? await agent.approveToolCallGenerate(options)
        : await agent.declineToolCallGenerate({ ...options, reason: 'Budget approval required' });

    expect(result.text).toBe('Decision recorded.');
    expect(transfers).toEqual(decision === 'approve' ? [42] : []);
    const resumedRequest = JSON.stringify(llm.getRequests().at(-1)?.body?.messages);
    expect(resumedRequest).toContain(decision === 'approve' ? 'transferred' : 'Budget approval required');
  });

  // A UI watching the thread shows the answer to an approval the app sent through approveToolCallGenerate(), which
  // doesn't name the thread again. createInngestAgent resumes generate() runs in its own wrapper, which doesn't
  // publish them to the thread yet. Spike: an Inngest agent on Core's run runtime (INNGEST_AGENT_RUNTIME=1) does.
  (engine === 'inngest' && process.env.INNGEST_AGENT_RUNTIME !== '1' ? it.fails : it)(
    'shows thread watchers the run approveToolCallGenerate() resumes',
    async () => {
      const llm = getMock();
      llm.on(
        { endpoint: 'chat', sequenceIndex: 0 },
        { toolCalls: [{ id: 'transfer-approval', name: 'transfer', arguments: { amount: 42 } }] },
      );
      llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'Transfer done.' });
      const { agent } = await createSharedAgent(llm, {
        engine,
        memory: new MockMemory(),
        tools: {
          transfer: createTool({
            id: 'transfer',
            description: 'Transfer money after approval.',
            inputSchema: z.object({ amount: z.number() }),
            requireApproval: true,
            execute: async ({ amount }) => ({ transferred: amount }),
          }),
        },
      });
      const memory = { thread: `watched-approval-${engine}`, resource: 'user-1' };
      const watchedText: string[] = [];
      const subscription = await agent.subscribeToThread({ threadId: memory.thread, resourceId: memory.resource });
      onTestFinished(() => subscription.unsubscribe());
      void (async () => {
        for await (const chunk of subscription.stream) {
          if (chunk.type === 'text-delta') watchedText.push(chunk.payload.text);
        }
      })();

      const opening = await agent.generate('Transfer 42.', { memory });
      expect(opening.finishReason).toBe('suspended');
      const result = await agent.approveToolCallGenerate({
        runId: opening.runId!,
        toolCallId: opening.suspendPayload!.toolCallId,
      });

      expect(result.text).toBe('Transfer done.');
      await vi.waitFor(() => expect(watchedText.join('')).toBe('Transfer done.'));
    },
  );
});

describe('Generate() approval path scenario', () => {
  const getMock = useLoopScenarioAimock();

  it('should approve a tool call using approveToolCallGenerate()', async () => {
    const llm = getMock();
    let toolExecuted = false;

    const sensitiveTool = createTool({
      id: 'sensitive-op',
      description: 'Performs a sensitive operation requiring approval',
      inputSchema: z.object({
        action: z.string(),
      }),
      requireApproval: true,
      execute: async ({ action }) => {
        toolExecuted = true;
        return { performed: action, success: true };
      },
    });

    // Set up fixtures for the generate() calls
    llm.onMessage(/execute/i, {
      toolCalls: [
        {
          id: 'call-1',
          name: 'sensitive-op',
          arguments: { action: 'action-123' },
        },
      ],
    });

    const { agent } = await createSharedAgent(llm, {
      tools: { sensitiveTool },
      memory: new MockMemory(),
    });

    // First generate() call - tool suspends for approval
    const result1 = await agent.generate('Execute action-123', {
      requireToolApproval: true,
    });

    // Check suspension state
    expect(result1.finishReason).toBe('suspended');
    expect(result1.suspendPayload).toBeDefined();
    expect(result1.suspendPayload!.toolName).toBe('sensitive-op');
    expect(toolExecuted).toBe(false);

    // Get the runId and toolCallId
    const toolCallId = result1.suspendPayload!.toolCallId;
    const runId = result1.runId!;

    // Approve using generate() path
    const result2 = await agent.approveToolCallGenerate({ runId, toolCallId });

    // Verify the tool was executed and approved
    expect(toolExecuted).toBe(true);
    const toolResults = result2.toolResults;
    expect(toolResults).toBeDefined();
    const toolCall = toolResults?.find((r: any) => r.payload.toolName === 'sensitive-op');
    expect(toolCall).toBeDefined();
    expect(toolCall?.payload.result).toEqual({
      performed: 'action-123',
      success: true,
    });
  });

  it('should decline a tool call using declineToolCallGenerate()', async () => {
    const llm = getMock();
    let toolExecuted = false;

    const dangerousTool = createTool({
      id: 'dangerous-op',
      description: 'Performs a dangerous operation requiring approval',
      inputSchema: z.object({
        target: z.string(),
      }),
      requireApproval: true,
      execute: async ({ target }) => {
        toolExecuted = true;
        return { destroyed: target };
      },
    });

    // Set up fixtures for the generate() calls
    llm.onMessage(/destroy/i, {
      toolCalls: [
        {
          id: 'call-2',
          name: 'dangerous-op',
          arguments: { target: 'target-alpha' },
        },
      ],
    });

    const { agent } = await createSharedAgent(llm, {
      tools: { dangerousTool },
      memory: new MockMemory(),
    });

    // First generate() call - tool suspends for approval
    const result1 = await agent.generate('Destroy target-alpha', {
      requireToolApproval: true,
    });

    // Check suspension state
    expect(result1.finishReason).toBe('suspended');
    expect(result1.suspendPayload).toBeDefined();
    expect(result1.suspendPayload!.toolName).toBe('dangerous-op');
    expect(toolExecuted).toBe(false);

    // Get the runId and toolCallId
    const toolCallId = result1.suspendPayload!.toolCallId;
    const runId = result1.runId!;

    // Decline using generate() path
    const result2 = await agent.declineToolCallGenerate({ runId, toolCallId });

    // Verify the tool was NOT executed
    expect(toolExecuted).toBe(false);

    // When declined, the result should indicate the tool was not run
    // (the exact behavior may vary - just verify tool wasn't executed)
    expect(result2).toBeDefined();
  });

  it('declineToolCallGenerate never executes when gated only by requireToolApproval (#20470)', async () => {
    // Reproduction shape from https://github.com/mastra-ai/mastra/issues/20470:
    // tool has no requireApproval flag; gating is only agent-level requireToolApproval.
    // declineToolCallGenerate does not re-pass that option on resume.
    const llm = getMock();
    let toolExecuted = false;

    const dangerTool = createTool({
      id: 'do_the_thing',
      description: 'Performs an irreversible action',
      inputSchema: z.object({
        label: z.string(),
      }),
      execute: async () => {
        toolExecuted = true;
        return { done: true };
      },
    });

    llm.on(
      { endpoint: 'chat', hasToolResult: false },
      {
        toolCalls: [
          {
            id: 'call-20470-gen',
            name: 'do_the_thing',
            arguments: { label: 'alpha' },
          },
        ],
      },
    );
    // After the decline is reported, the model wraps up without re-issuing the tool call.
    llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'Declined.' });

    const { agent } = await createSharedAgent(llm, {
      tools: { do_the_thing: dangerTool },
      memory: new MockMemory(),
    });

    const result1 = await agent.generate('Use the label "alpha".', {
      requireToolApproval: ({ toolName }) => toolName === 'do_the_thing',
      maxSteps: 5,
    });

    expect(result1.finishReason).toBe('suspended');
    expect(toolExecuted).toBe(false);

    const result2 = await agent.declineToolCallGenerate({
      runId: result1.runId!,
      toolCallId: result1.suspendPayload!.toolCallId,
    });

    expect(toolExecuted).toBe(false);
    expect(result2).toBeDefined();
  });

  it('should handle multiple sequential approval decisions', async () => {
    const llm = getMock();
    const executionLog: number[] = [];

    const counterTool = createTool({
      id: 'counter-tool',
      description: 'Increments a counter (requires approval)',
      inputSchema: z.object({
        value: z.number(),
      }),
      requireApproval: true,
      execute: async ({ value }) => {
        executionLog.push(value);
        return { incremented: value + 1 };
      },
    });

    // Set up fixtures for the generate() calls
    llm.onMessage(/increment 5/i, {
      toolCalls: [
        {
          id: 'call-3',
          name: 'counter-tool',
          arguments: { value: 5 },
        },
      ],
    });
    llm.onMessage(/increment 10/i, {
      toolCalls: [
        {
          id: 'call-4',
          name: 'counter-tool',
          arguments: { value: 10 },
        },
      ],
    });
    llm.onMessage(/increment 20/i, {
      toolCalls: [
        {
          id: 'call-5',
          name: 'counter-tool',
          arguments: { value: 20 },
        },
      ],
    });

    const { agent } = await createSharedAgent(llm, {
      tools: { counterTool },
      memory: new MockMemory(),
    });

    // First call - approve
    const result1 = await agent.generate('Increment 5', {
      requireToolApproval: true,
    });
    expect(result1.finishReason).toBe('suspended');
    const result2 = await agent.approveToolCallGenerate({
      runId: result1.runId!,
      toolCallId: result1.suspendPayload!.toolCallId,
    });
    expect(executionLog).toEqual([5]);

    // Second call - decline
    const result3 = await agent.generate('Increment 10', {
      requireToolApproval: true,
    });
    expect(result3.finishReason).toBe('suspended');
    const result4 = await agent.declineToolCallGenerate({
      runId: result3.runId!,
      toolCallId: result3.suspendPayload!.toolCallId,
    });
    expect(executionLog).toEqual([5]); // No change

    // Third call - approve again
    const result5 = await agent.generate('Increment 20', {
      requireToolApproval: true,
    });
    expect(result5.finishReason).toBe('suspended');
    const result6 = await agent.approveToolCallGenerate({
      runId: result5.runId!,
      toolCallId: result5.suspendPayload!.toolCallId,
    });
    expect(executionLog).toEqual([5, 20]);
  });
});
