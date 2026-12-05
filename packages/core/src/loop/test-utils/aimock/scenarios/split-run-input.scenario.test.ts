import { stepCountIs } from '@internal/ai-sdk-v5';
import { describe, expect, vi } from 'vitest';
import { z } from 'zod/v4';
import { MockMemory } from '../../../../memory/mock';
import { RequestContext } from '../../../../request-context';
import { createTool } from '../../../../tools';
import { runLoopScenario, useLoopScenarioAimock } from '../aimock-scenario';
import { pinLostState, waitForPrerequisite } from '../split-pins';

/**
 * Run input that only reaches another instance as JSON (request context, structured output schema),
 * and title callbacks that live on the instance that started the run.
 */
describe('AIMock split pins: run input and titles', () => {
  const getMock = useLoopScenarioAimock();

  pinLostState('requestContext', 'a non-JSON request context value reaches the tool', async engine => {
    const requestContext = new RequestContext();
    requestContext.set('directory', { find: (name: string) => `found ${name}` });
    const lookup = createTool({
      id: 'lookup',
      description: 'Look up a name',
      inputSchema: z.object({ name: z.string() }),
      execute: async ({ name }, context) => {
        const directory = context?.requestContext?.get('directory') as { find?: (name: string) => string } | undefined;
        return { result: directory?.find?.(name) ?? 'missing' };
      },
    });
    const { chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Look up ada',
      tools: { lookup },
      requestContext,
      stopWhen: stepCountIs(3),
      collectChunks: true,
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call-lookup', name: 'lookup', arguments: { name: 'ada' } }] },
        );
        llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'Done.' });
      },
    });
    const result = (chunks ?? []).find((chunk: any) => chunk.type === 'tool-result') as any;
    expect(result?.payload?.result).toEqual({ result: 'found ada' });
  });

  pinLostState('structuredOutput', 'the saved answer keeps the structured output schema transforms', async engine => {
    const memory = new MockMemory();
    const threadId = 'split-structured-output';
    const resourceId = 'user-1';
    await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Name the status',
      memory,
      threadId,
      resourceId,
      structuredOutput: { schema: z.object({ status: z.string().toUpperCase() }) },
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: JSON.stringify({ status: 'ok' }) });
      },
    });
    await vi.waitFor(async () => {
      const saved = (await memory.recall({ threadId, resourceId })).messages;
      const answer = saved.findLast(message => message.role === 'assistant');
      expect(answer?.content.metadata?.structuredOutput).toEqual({ status: 'OK' });
    });
  });

  const TITLE_INSTRUCTIONS = 'TITLE_INSTRUCTIONS: name this conversation';
  const isTitleRequest = (request: any) => {
    const messages: any[] = request?.body?.messages ?? request?.messages ?? [];
    return JSON.stringify(messages.find(m => m.role === 'system')?.content ?? '').includes(TITLE_INSTRUCTIONS);
  };

  pinLostState('onTitleGenerated', 'onTitleGenerated is called with the saved title', async engine => {
    const memory = new MockMemory({ options: { generateTitle: { instructions: TITLE_INSTRUCTIONS } } });
    const onTitleGenerated = vi.fn();
    await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Recommend a book',
      memory,
      threadId: 'split-title-callback',
      resourceId: 'user-1',
      onTitleGenerated,
      fixtures: llm => {
        llm.on({ endpoint: 'chat', predicate: isTitleRequest }, { content: 'Book Picks' });
        llm.on({ endpoint: 'chat' }, { content: 'Try Dune.' });
      },
    });
    await waitForPrerequisite(
      'the generated title is saved',
      async () => (await memory.getThreadById({ threadId: 'split-title-callback' }))?.title === 'Book Picks',
    );
    expect(onTitleGenerated).toHaveBeenCalledWith('Book Picks');
  });

  pinLostState('streamThreadTitle', 'generateTitle.emitEvent streams the title before finish', async engine => {
    const memory = new MockMemory({
      options: { generateTitle: { instructions: TITLE_INSTRUCTIONS, emitEvent: true } },
    });
    const { chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Explain qubits',
      memory,
      threadId: 'split-title-emit',
      resourceId: 'user-1',
      collectChunks: true,
      fixtures: llm => {
        llm.on({ endpoint: 'chat', predicate: isTitleRequest }, { content: 'Quantum Basics' });
        llm.on({ endpoint: 'chat' }, { content: 'Qubits can be 0 and 1.' });
      },
    });
    await waitForPrerequisite(
      'the generated title is saved',
      async () => (await memory.getThreadById({ threadId: 'split-title-emit' }))?.title === 'Quantum Basics',
    );
    expect(chunks?.find((chunk: any) => chunk.type === 'data-thread-title')).toMatchObject({
      data: { threadId: 'split-title-emit', title: 'Quantum Basics' },
    });
  });
});
