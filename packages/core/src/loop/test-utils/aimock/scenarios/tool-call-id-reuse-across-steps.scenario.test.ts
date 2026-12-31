import { stepCountIs } from '@internal/ai-sdk-v5';
import { it, expect } from 'vitest';
import { z } from 'zod';
import { MockMemory } from '../../../../memory/mock';
import { createTool } from '../../../../tools';
import { runLoopScenario, useLoopScenarioAimock, describeForAllEngines } from '../aimock-scenario';

/**
 * Some OpenAI-compatible gateways restart tool-call numbering on every response, so one run's
 * steps can all call tools as `call_0`. Every step is merged into one assistant message and
 * calls are matched to results by `toolCallId`, so the second call was dropped and the next
 * prompt paired the first call with the wrong result (or, when output processors were
 * registered, e.g. by memory, with its own result again). A reused id now gets a fresh one. (#31609)
 */
describeForAllEngines('AIMock loop scenario: tool-call id reused across steps of one run', engine => {
  const getMock = useLoopScenarioAimock();

  const lookup = () =>
    createTool({
      id: 'lookup',
      description: 'Look something up',
      inputSchema: z.object({ q: z.string() }),
      execute: async ({ q }) => ({ answer: `result-${q}` }),
    });

  // Each assistant tool call in the request, with the tool message that answers it.
  const toolPairs = (messages: any[]) => {
    const results = new Map<string, string>(
      messages
        .filter(message => message.role === 'tool')
        .map(message => [message.tool_call_id, String(message.content)]),
    );
    return messages.flatMap(message =>
      (message.tool_calls ?? []).map((call: { id: string }) => ({ id: call.id, result: results.get(call.id) })),
    );
  };

  for (const withMemory of [false, true]) {
    it(`keeps both calls and their own results when the model reuses a tool-call id${withMemory ? ' (memory)' : ''} (#31609)`, async () => {
      const memory = withMemory ? new MockMemory() : undefined;
      const { output } = await runLoopScenario({
        engine,
        llm: getMock(),
        prompt: 'Look up a, then b',
        tools: { lookup: lookup() },
        stopWhen: stepCountIs(5),
        ...(memory ? { memory, threadId: `reused-call-id-${engine}`, resourceId: 'user-1' } : {}),
        fixtures: llm => {
          llm.on(
            { endpoint: 'chat', sequenceIndex: 0 },
            { toolCalls: [{ id: 'call_0', name: 'lookup', arguments: { q: 'a' } }] },
          );
          llm.on(
            { endpoint: 'chat', sequenceIndex: 1 },
            { toolCalls: [{ id: 'call_0', name: 'lookup', arguments: { q: 'b' } }] },
          );
          llm.on({ endpoint: 'chat', sequenceIndex: 2 }, { content: 'Done.' });
        },
      });

      expect(await output.text).toBe('Done.');
      const requests = getMock().getRequests();
      expect(requests).toHaveLength(3);

      // Both calls reach the next prompt under distinct ids, each answered by its own result.
      const pairs = toolPairs(requests[2]!.body!.messages as any[]);
      expect(pairs).toHaveLength(2);
      expect(pairs[0]!.id).toBe('call_0');
      expect(pairs[1]!.id).not.toBe('call_0');
      // OpenAI Chat Completions rejects tool-call ids longer than 40 characters on replay.
      expect(pairs[1]!.id).toMatch(/^call_0_[0-9a-f]{8}$/);
      expect(pairs[0]!.result).toContain('result-a');
      expect(pairs[1]!.result).toContain('result-b');

      const streamedResults = (await output.steps).flatMap(step =>
        step.toolResults.map(result => [(result.payload.args as { q: string }).q, result.payload.result]),
      );
      expect(streamedResults).toEqual([
        ['a', { answer: 'result-a' }],
        ['b', { answer: 'result-b' }],
      ]);

      if (memory) {
        const { messages } = await memory.recall({ threadId: `reused-call-id-${engine}`, resourceId: 'user-1' });
        const serialized = JSON.stringify(messages);
        expect(serialized).toContain('result-a');
        expect(serialized).toContain('result-b');
      }
    });

    it(`leaves distinct tool-call ids unchanged${withMemory ? ' (memory)' : ''}`, async () => {
      const memory = withMemory ? new MockMemory() : undefined;
      await runLoopScenario({
        engine,
        llm: getMock(),
        prompt: 'Look up a, then b',
        tools: { lookup: lookup() },
        stopWhen: stepCountIs(5),
        ...(memory ? { memory, threadId: `distinct-call-id-${engine}`, resourceId: 'user-1' } : {}),
        fixtures: llm => {
          llm.on(
            { endpoint: 'chat', sequenceIndex: 0 },
            { toolCalls: [{ id: 'call_0', name: 'lookup', arguments: { q: 'a' } }] },
          );
          llm.on(
            { endpoint: 'chat', sequenceIndex: 1 },
            { toolCalls: [{ id: 'call_1', name: 'lookup', arguments: { q: 'b' } }] },
          );
          llm.on({ endpoint: 'chat', sequenceIndex: 2 }, { content: 'Done.' });
        },
      });

      const pairs = toolPairs(getMock().getRequests()[2]!.body!.messages as any[]);
      expect(pairs.map(pair => pair.id)).toEqual(['call_0', 'call_1']);
      expect(pairs[0]!.result).toContain('result-a');
      expect(pairs[1]!.result).toContain('result-b');
    });
  }
});
