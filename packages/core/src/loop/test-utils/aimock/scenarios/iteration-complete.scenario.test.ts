import { it, expect } from 'vitest';
import { z } from 'zod/v4';
import { createTool } from '../../../../tools';
import {
  createSharedAgent,
  runLoopScenario,
  useLoopScenarioAimock,
  describeForAllEngines,
  isDurableEngineVariant,
} from '../aimock-scenario';
import type { IterationCompleteContext } from '../../../../agent';

/**
 * Regression class: onIterationComplete hook — supervisor iteration tracking.
 *
 * The `onIterationComplete` hook fires after each iteration of the agent loop,
 * providing visibility into what happened (text, tool calls) and the ability
 * to control whether to continue. This scenario proves:
 *
 * 1. The hook receives the correct context (iteration number, tool calls, tool results).
 * 2. The hook can stop iteration early by returning `continue: false`.
 * 3. The hook can inject feedback that the model sees on the next iteration.
 */
describeForAllEngines('AIMock loop scenario: onIterationComplete hook', engine => {
  const itFailsOnInngest = engine === 'inngest' ? it.fails : it;
  const getMock = useLoopScenarioAimock();

  // Inngest's agentic loop doesn't call onIterationComplete: it was left out of the Inngest parity work (#28232).
  itFailsOnInngest('onIterationComplete receives iteration context with tool calls and results', async () => {
    const iterations: IterationCompleteContext[] = [];

    const addTool = createTool({
      id: 'add',
      description: 'Add two numbers',
      inputSchema: z.object({ a: z.number(), b: z.number() }),
      outputSchema: z.object({ sum: z.number() }),
      execute: async ({ a, b }) => ({ sum: a + b }),
    });

    const { chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Add 2 and 3',
      tools: { add: addTool },
      stopWhen: ({ steps }: { steps: number }) => steps >= 2,
      collectChunks: true,
      onIterationComplete: async (context: IterationCompleteContext) => {
        iterations.push(context);
      },
      fixtures: llm => {
        // First iteration: call the add tool
        llm.on(
          { endpoint: 'chat', sequenceIndex: 0 },
          {
            toolCalls: [{ id: 'call_add_1', name: 'add', arguments: { a: 2, b: 3 } }],
          },
        );
        // Second iteration: summarize the result (match on toolCallId)
        llm.on(
          { endpoint: 'chat', toolCallId: 'call_add_1', hasToolResult: true },
          { content: 'The sum of 2 and 3 is 5.' },
        );
      },
    });

    // Should have 2 iterations
    expect(iterations).toHaveLength(2);

    // First iteration: tool call
    expect(iterations[0].iteration).toBe(1);
    expect(iterations[0].toolCalls).toHaveLength(1);
    expect(iterations[0].toolCalls[0].name).toBe('add');
    expect(iterations[0].toolCalls[0].args).toEqual({ a: 2, b: 3 });
    expect(iterations[0].toolResults).toHaveLength(1);
    expect(iterations[0].toolResults[0]).toMatchObject({
      id: 'call_add_1',
      name: 'add',
      result: { sum: 5 },
    });
    expect(iterations[0].isFinal).toBe(false);

    // Second iteration: final response
    expect(iterations[1].iteration).toBe(2);
    expect(iterations[1].toolResults).toEqual([]);
    expect(iterations[1].isFinal).toBe(true);

    // Verify the final output contains the expected text
    const textDeltas = chunks?.filter(c => c.type === 'text-delta') || [];
    const text = textDeltas.map((c: any) => c.payload?.text || '').join('');
    expect(text).toContain('sum of 2 and 3 is 5');
  });

  // Inngest's agentic loop doesn't call onIterationComplete: it was left out of the Inngest parity work (#28232).
  itFailsOnInngest('onIterationComplete can stop iteration early with continue: false', async () => {
    const iterations: IterationCompleteContext[] = [];

    const searchTool = createTool({
      id: 'search',
      description: 'Search for information',
      inputSchema: z.object({ query: z.string() }),
      outputSchema: z.object({ result: z.string() }),
      execute: async ({ query }) => ({ result: `Found: ${query}` }),
    });

    const { chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Search for test',
      tools: { search: searchTool },
      stopWhen: ({ steps }: { steps: number }) => steps >= 5, // Would normally run 5 steps
      collectChunks: true,
      onIterationComplete: async (context: IterationCompleteContext) => {
        iterations.push(context);
        // Stop after 2 iterations even though stopWhen allows 5
        if (context.iteration >= 2) {
          return { continue: false };
        }
      },
      fixtures: llm => {
        // First iteration: call search
        llm.on(
          { endpoint: 'chat', sequenceIndex: 0 },
          {
            toolCalls: [{ id: 'call_search_0', name: 'search', arguments: { query: 'query 0' } }],
          },
        );
        // Second iteration: return text (should stop here)
        llm.on({ endpoint: 'chat', toolCallId: 'call_search_0', hasToolResult: true }, { content: 'Response 1' });
        // Third+ iterations: should not be reached
        llm.on({ endpoint: 'chat', sequenceIndex: 2, hasToolResult: true }, { content: 'Response 2' });
      },
    });

    // Should have stopped at 2 iterations, not 5
    expect(iterations).toHaveLength(2);
    expect(iterations[1].iteration).toBe(2);

    // Final output should be from iteration 2
    const textDeltas = chunks?.filter(c => c.type === 'text-delta') || [];
    const text = textDeltas.map((c: any) => c.payload?.text || '').join('');
    expect(text).toBe('Response 1');
  });

  // Inngest's agentic loop doesn't call onIterationComplete: it was left out of the Inngest parity work (#28232).
  itFailsOnInngest('onIterationComplete can inject feedback (basic verification)', async () => {
    const iterations: IterationCompleteContext[] = [];
    let feedbackInjected = false;

    const searchTool = createTool({
      id: 'search',
      description: 'Search for information',
      inputSchema: z.object({ query: z.string() }),
      outputSchema: z.object({ result: z.string() }),
      execute: async ({ query }) => ({ result: `Found: ${query}` }),
    });

    await runLoopScenario({
      engine,
      llm: getMock(),
      // Agents now resolve the shared stability error processors, whose retry would change the
      // request/step counts this case asserts. Opt out to keep its subject under test.
      errorProcessors: [],
      prompt: 'Search for test',
      tools: { search: searchTool },
      stopWhen: ({ steps }: { steps: number }) => steps >= 2,
      collectChunks: true,
      onIterationComplete: async (context: IterationCompleteContext) => {
        iterations.push(context);
        // On first iteration with tool call, inject feedback
        if (context.iteration === 1 && context.toolCalls.length > 0) {
          feedbackInjected = true;
          return {
            feedback: 'Additional context provided.',
            continue: true,
          };
        }
      },
      fixtures: llm => {
        // First iteration: call search
        llm.on(
          { endpoint: 'chat', sequenceIndex: 0 },
          {
            toolCalls: [{ id: 'call_search_1', name: 'search', arguments: { query: 'test query' } }],
          },
        );
        // Second iteration: return final text
        llm.on(
          { endpoint: 'chat', toolCallId: 'call_search_1', hasToolResult: true },
          { content: 'Search completed with additional context.' },
        );
      },
    });

    // Verify the hook was called and feedback was injected
    expect(feedbackInjected).toBe(true);
    expect(iterations).toHaveLength(2);
    expect(iterations[0].toolCalls[0].name).toBe('search');
    expect(iterations[1].isFinal).toBe(true);
  });

  async function streamWithHook(
    options: {
      tools?: Record<string, ReturnType<typeof createTool>>;
      maxSteps?: number;
      stopWhen?: () => boolean;
    },
    prompt: string,
  ) {
    const { agent } = await createSharedAgent(getMock(), { engine, tools: options.tools, errorProcessors: [] });
    const iterations: IterationCompleteContext[] = [];
    const result: any = await agent.stream(prompt, {
      ...(options.maxSteps ? { maxSteps: options.maxSteps } : {}),
      ...(options.stopWhen ? { stopWhen: options.stopWhen } : {}),
      onIterationComplete: async (context: IterationCompleteContext) => {
        iterations.push(context);
      },
    });
    await ('output' in result ? result.output : result).consumeStream();
    return iterations;
  }

  itFailsOnInngest('tells the hook which tool failed and why', async () => {
    getMock().on(
      { endpoint: 'chat', sequenceIndex: 0 },
      { toolCalls: [{ id: 'call_lookup_1', name: 'lookup', arguments: { orderId: 'A-1' } }] },
    );
    getMock().on(
      { endpoint: 'chat', toolCallId: 'call_lookup_1', hasToolResult: true },
      { content: 'The order service is down, try again later.' },
    );
    const lookup = createTool({
      id: 'lookup',
      description: 'Look up an order',
      inputSchema: z.object({ orderId: z.string() }),
      execute: async () => {
        throw new Error('order service down');
      },
    });

    const iterations = await streamWithHook({ tools: { lookup } }, 'Where is order A-1?');

    const [failed] = iterations[0].toolResults;
    expect(failed).toMatchObject({ id: 'call_lookup_1', name: 'lookup', result: 'order service down' });
    expect(failed.error).toBeInstanceOf(Error);
    expect(failed.error?.message).toBe('order service down');
  });

  itFailsOnInngest.each([
    { label: 'the default step limit', maxSteps: undefined, expected: 5 },
    { label: 'the caller step limit', maxSteps: 3, expected: 3 },
  ])('tells the hook $label', async ({ maxSteps, expected }) => {
    getMock().on({ endpoint: 'chat', sequenceIndex: 0 }, { content: 'Done.' });

    const iterations = await streamWithHook({ maxSteps }, 'Say done.');

    expect(iterations.map(iteration => iteration.maxIterations)).toEqual([expected]);
  });

  // With `stopWhen` and no `maxSteps`, a regular agent has no step limit, while durable agents still stop at 5.
  itFailsOnInngest.each([
    { label: 'no step limit', maxSteps: undefined, expected: isDurableEngineVariant(engine) ? 5 : undefined },
    { label: 'the caller step limit', maxSteps: 3, expected: 3 },
  ])('tells the hook the step limit with stopWhen and $label', async ({ maxSteps, expected }) => {
    getMock().on({ endpoint: 'chat', sequenceIndex: 0 }, { content: 'Done.' });

    const iterations = await streamWithHook({ maxSteps, stopWhen: () => false }, 'Say done.');

    expect(iterations.map(iteration => iteration.maxIterations)).toEqual([expected]);
  });
});
