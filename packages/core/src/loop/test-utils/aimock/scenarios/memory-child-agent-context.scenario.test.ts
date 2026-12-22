import type { LLMock } from '@copilotkit/aimock';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { MockMemory } from '../../../../memory/mock';
import { parseMemoryRequestContext } from '../../../../memory/types';
import type { Processor } from '../../../../processors';
import { createTool } from '../../../../tools';
import { createSharedAgent, describeForAllEngines, useLoopScenarioAimock } from '../aimock-scenario';

/**
 * A tool that asks another agent often hands it the request context it was called with. That context
 * carries the calling run's memory, so the child must not read the parent's thread unless it has none of
 * its own options, and the parent's processors must still see the parent's thread once the child is done.
 */
describeForAllEngines('AIMock loop scenario: child agent called from a tool', engine => {
  const getMock = useLoopScenarioAimock();

  // What a working memory, semantic recall or custom output processor reads to find its run's thread.
  function recordThreadInto(id: string, threads: Array<string | undefined>): Processor {
    return {
      id,
      processOutputResult: ({ messages, requestContext }) => {
        threads.push(parseMemoryRequestContext(requestContext)?.thread?.id);
        return messages;
      },
    };
  }

  async function askSpecialistFromParent(
    llm: LLMock,
    {
      childMemory,
      quickSibling = false,
    }: { childMemory?: { thread: string; resource: string }; quickSibling?: boolean } = {},
  ) {
    const memory = new MockMemory();
    await memory.saveThread({
      thread: {
        id: 'parent-thread',
        resourceId: 'user-1',
        title: '',
        metadata: {},
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    await memory.updateWorkingMemory({
      threadId: 'parent-thread',
      resourceId: 'user-1',
      workingMemory: 'Prefers the code word TANGERINE',
      memoryConfig: { workingMemory: { enabled: true } },
    });

    // With a quick sibling tool, the child keeps running until that sibling has finished.
    let childStarted!: () => void;
    const childRunning = new Promise<void>(resolve => (childStarted = resolve));
    let siblingFinished!: () => void;
    const siblingDone = new Promise<void>(resolve => (siblingFinished = resolve));
    const waitForSibling: Processor = {
      id: 'wait-for-sibling',
      processInput: async ({ messages }) => {
        childStarted();
        await siblingDone;
        return messages;
      },
    };
    const quickCheck = createTool({
      id: 'quick_check',
      description: 'Check the build status',
      inputSchema: z.object({}),
      execute: async () => {
        await childRunning;
        setTimeout(siblingFinished, 20);
        return { status: 'green' };
      },
    });

    const threadsSeenByChild: Array<string | undefined> = [];
    const child = await createSharedAgent(llm, {
      engine,
      memory,
      ...(quickSibling ? { inputProcessors: [waitForSibling] } : {}),
      agentOutputProcessors: [recordThreadInto('record-child-thread', threadsSeenByChild)],
    });
    const askSpecialist = createTool({
      id: 'ask_specialist',
      description: 'Ask the specialist agent',
      inputSchema: z.object({}),
      execute: async (_input, context) => {
        const result = await child.agent.stream('What should I ship first?', {
          requestContext: context?.requestContext,
          ...(childMemory ? { memory: childMemory } : {}),
        });
        const output = 'output' in result ? (result.output as typeof result) : result;
        await output.consumeStream();
        return { answer: 'Ship the fix first.' };
      },
    });
    llm.on(
      { endpoint: 'chat', sequenceIndex: 0 },
      {
        toolCalls: [
          { name: 'ask_specialist', arguments: '{}' },
          ...(quickSibling ? [{ name: 'quick_check', arguments: '{}' }] : []),
        ],
      },
    );
    llm.on({ endpoint: 'chat', sequenceIndex: 1 }, { content: 'Ship the fix first.' });
    llm.on({ endpoint: 'chat', sequenceIndex: 2 }, { content: 'The specialist says to ship the fix first.' });

    const threadsSeenByParent: Array<string | undefined> = [];
    const parent = await createSharedAgent(llm, {
      engine,
      memory,
      tools: { ask_specialist: askSpecialist, ...(quickSibling ? { quick_check: quickCheck } : {}) },
      agentOutputProcessors: [recordThreadInto('record-parent-thread', threadsSeenByParent)],
    });
    const result = await parent.agent.stream('Ask the specialist what to ship', {
      memory: { thread: 'parent-thread', resource: 'user-1', options: { workingMemory: { enabled: true } } },
    });
    const output = 'output' in result ? (result.output as typeof result) : result;
    await output.consumeStream();

    const bodies = llm.getRequests().map(request => JSON.stringify(request.body));
    return {
      memory,
      threadsSeenByParent,
      threadsSeenByChild,
      childBody: bodies.find(body => body.includes('What should I ship first?')),
      parentBodies: bodies.filter(body => body.includes('Ask the specialist what to ship')),
    };
  }

  // The Inngest host Mastra is shared by every scenario in the run.
  it.skipIf(engine === 'inngest')(
    "keeps the parent's working memory out of a child run without memory options",
    async () => {
      const { memory, threadsSeenByParent, childBody, parentBodies } = await askSpecialistFromParent(getMock());

      expect(childBody).toBeDefined();
      expect(childBody).not.toContain('TANGERINE');
      expect(parentBodies).toHaveLength(2);
      expect(threadsSeenByParent).toEqual(['parent-thread']);

      const { messages } = await memory.recall({ threadId: 'parent-thread', resourceId: 'user-1' });
      const saved = JSON.stringify(messages);
      expect(saved).toContain('Ask the specialist what to ship');
      expect(saved).toContain('The specialist says to ship the fix first.');
    },
  );

  it.skipIf(engine === 'inngest')(
    "gives the parent's processors the parent's thread after a child run on a thread of its own",
    async () => {
      const { memory, threadsSeenByParent, parentBodies } = await askSpecialistFromParent(getMock(), {
        childMemory: { thread: 'specialist-thread', resource: 'user-1' },
      });

      expect(parentBodies).toHaveLength(2);
      expect(threadsSeenByParent).toEqual(['parent-thread']);

      const { messages } = await memory.recall({ threadId: 'specialist-thread', resourceId: 'user-1' });
      expect(JSON.stringify(messages)).toContain('What should I ship first?');
    },
  );

  it.skipIf(engine === 'inngest')("keeps a child's thread in place while a sibling tool finishes first", async () => {
    const { threadsSeenByParent, threadsSeenByChild } = await askSpecialistFromParent(getMock(), {
      childMemory: { thread: 'specialist-thread', resource: 'user-1' },
      quickSibling: true,
    });

    expect(threadsSeenByChild).toEqual(['specialist-thread']);
    expect(threadsSeenByParent).toEqual(['parent-thread']);
  });
});
