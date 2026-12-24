/**
 * @file generate() provider call scenario
 * @description generate() asks the provider for a non-streaming reply on every
 *              step, on every engine, including steps that run after a resume.
 */

import { expect, it } from 'vitest';
import { z } from 'zod/v4';
import { MockMemory } from '../../../../memory/mock';
import { createTool } from '../../../../tools';
import { createSharedAgent, describeForAllEngines, useLoopScenarioAimock } from '../aimock-scenario';

const streamedRequests = (requests: { body?: any }[]) => requests.map(request => request.body?.stream === true);

describeForAllEngines('AIMock loop scenario: generate() provider call', engine => {
  const getMock = useLoopScenarioAimock();

  // Technical: durable and evented generate() called the provider's streaming method, so
  // providers or proxies that only serve non-streaming replies failed on those engines.
  it.each([
    ['generate', false],
    ['stream', true],
  ] as const)('%s() uses the matching provider call on every step', async (method, streamed) => {
    const llm = getMock();
    llm.on({ endpoint: 'chat', sequenceIndex: 0 }, { toolCalls: [{ id: 'call-1', name: 'lookup', arguments: {} }] });
    llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'Found it.' });
    const { agent } = await createSharedAgent(llm, {
      engine,
      tools: {
        lookup: createTool({
          id: 'lookup',
          description: 'Look something up.',
          inputSchema: z.object({}),
          execute: async () => ({ found: true }),
        }),
      },
    });

    if (method === 'generate') {
      expect((await agent.generate('Look it up.', { maxSteps: 3 })).text).toBe('Found it.');
    } else {
      const run = await agent.stream('Look it up.', { maxSteps: 3 });
      try {
        let text = '';
        for await (const chunk of run.fullStream) if (chunk.type === 'text-delta') text += chunk.payload.text;
        expect(text).toBe('Found it.');
      } finally {
        (run as { cleanup?: () => void }).cleanup?.();
      }
    }

    expect(streamedRequests(llm.getRequests())).toEqual([streamed, streamed]);
  });

  it('keeps the non-streaming provider call after generate() resumes an approved tool', async () => {
    const llm = getMock();
    llm.on(
      { endpoint: 'chat', sequenceIndex: 0 },
      { toolCalls: [{ id: 'approve-1', name: 'transfer', arguments: { amount: 1 } }] },
    );
    llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'Transferred.' });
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

    const opening = await agent.generate('Transfer 1.', { maxSteps: 3 });
    expect(opening.finishReason).toBe('suspended');
    const result = await agent.approveToolCallGenerate({
      runId: opening.runId!,
      toolCallId: opening.suspendPayload!.toolCallId,
      maxSteps: 3,
    });

    expect(result.text).toBe('Transferred.');
    expect(streamedRequests(llm.getRequests())).toEqual([false, false]);
  });
});
