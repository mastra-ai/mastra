import { it, expect } from 'vitest';
import { MockMemory } from '../../../../memory/mock';
import type { InputProcessor, OutputProcessor } from '../../../../processors';
import {
  runLoopScenario,
  useLoopScenarioAimock,
  describeForAllEngines,
  isDurableEngineVariant,
} from '../aimock-scenario';

/**
 * Regression class: what a run writes to the memory thread.
 *
 * - readOnly memory recalls history but must not save the new turn.
 * - An input processor that throws must leave the user message plus an
 *   assistant message carrying the error, so the thread shows why it failed.
 * - A TripWire is a deliberate stop, not a failure: no error parts are saved.
 */
describeForAllEngines('AIMock loop scenario: memory save rules', engine => {
  const getMock = useLoopScenarioAimock();

  async function newThread(memory: MockMemory, threadId: string, resourceId: string) {
    await memory.createThread({ threadId, resourceId });
  }

  it('does not save the turn when memory is readOnly', async () => {
    const memory = new MockMemory();
    const threadId = 'readonly-thread';
    const resourceId = 'readonly-resource';
    await newThread(memory, threadId, resourceId);

    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'READONLY_PROMPT',
      memory,
      threadId,
      resourceId,
      memoryOptions: { readOnly: true },
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: 'READONLY_REPLY' });
      },
    });

    expect(await output.text).toBe('READONLY_REPLY');
    const { messages } = await memory.recall({ threadId, resourceId });
    expect(messages).toEqual([]);
  });

  it('does not save the turn when readOnly is set on the Memory constructor (#33048)', async () => {
    const memory = new MockMemory({ options: { readOnly: true } });
    const threadId = 'ctor-readonly-thread';
    const resourceId = 'ctor-readonly-resource';
    await newThread(memory, threadId, resourceId);
    const seed = (id: string, role: 'user' | 'assistant', text: string) => ({
      id,
      role,
      threadId,
      resourceId,
      createdAt: new Date(Date.now() - (role === 'user' ? 2000 : 1000)),
      content: { format: 2 as const, parts: [{ type: 'text' as const, text }] },
    });
    await memory.saveMessages({
      messages: [seed('seed-user', 'user', 'EARLIER_QUESTION'), seed('seed-assistant', 'assistant', 'EARLIER_ANSWER')],
    });

    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'CTOR_READONLY_PROMPT',
      memory,
      threadId,
      resourceId,
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: 'CTOR_READONLY_REPLY' });
      },
    });

    expect(await output.text).toBe('CTOR_READONLY_REPLY');
    const request = JSON.stringify(
      getMock()
        .getRequests()
        .find(r => JSON.stringify(r.body).includes('CTOR_READONLY_PROMPT'))?.body,
    );
    expect(request).toContain('EARLIER_QUESTION');
    expect(request).toContain('EARLIER_ANSWER');
    const { messages } = await memory.recall({ threadId, resourceId });
    expect(messages.map(m => m.id)).toEqual(['seed-user', 'seed-assistant']);
  });

  it('lets a per-call readOnly: false override a readOnly Memory constructor', async () => {
    const memory = new MockMemory({ options: { readOnly: true } });
    const threadId = 'ctor-readonly-override-thread';
    const resourceId = 'ctor-readonly-override-resource';
    await newThread(memory, threadId, resourceId);

    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'CTOR_OVERRIDE_PROMPT',
      memory,
      threadId,
      resourceId,
      memoryOptions: { readOnly: false },
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: 'CTOR_OVERRIDE_REPLY' });
      },
    });

    expect(await output.text).toBe('CTOR_OVERRIDE_REPLY');
    const { messages } = await memory.recall({ threadId, resourceId });
    expect(messages.map(m => m.role)).toEqual(['user', 'assistant']);
  });

  it('saves the turn when observational memory is switched off', async () => {
    const memory = new MockMemory();
    const threadId = 'om-disabled-thread';
    const resourceId = 'om-disabled-resource';
    await newThread(memory, threadId, resourceId);

    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'OM_DISABLED_PROMPT',
      memory,
      threadId,
      resourceId,
      memoryOptions: { observationalMemory: { enabled: false } },
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: 'OM_DISABLED_REPLY' });
      },
    });

    expect(await output.text).toBe('OM_DISABLED_REPLY');
    const { messages } = await memory.recall({ threadId, resourceId });
    expect(messages.map(m => m.role)).toEqual(['user', 'assistant']);
    expect(JSON.stringify(messages)).toContain('OM_DISABLED_PROMPT');
    expect(JSON.stringify(messages)).toContain('OM_DISABLED_REPLY');
  });

  // #33470: durable agents used to log and release the unchecked answer here.
  it('fails the turn when an output processor fails and observational memory is switched off', async () => {
    const memory = new MockMemory();
    const threadId = 'om-disabled-output-error-thread';
    const resourceId = 'om-disabled-output-error-resource';
    await newThread(memory, threadId, resourceId);
    const failing: OutputProcessor = {
      id: 'failing-output-processor',
      processOutputResult: async () => {
        throw new Error('OUTPUT_PROCESSOR_FAILURE');
      },
    };

    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'OUTPUT_ERROR_PROMPT',
      memory,
      threadId,
      resourceId,
      outputProcessors: [failing],
      memoryOptions: { observationalMemory: { enabled: false } },
      expectStreamError: true,
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: 'OUTPUT_ERROR_REPLY' });
      },
    });
    await output.consumeStream().catch(() => {});

    expect(String(output.error)).toContain('OUTPUT_PROCESSOR_FAILURE');
  });

  it('saves the user message and the error when an input processor throws', async () => {
    for (const rotate of [false, true]) {
      const memory = new MockMemory();
      const threadId = `processor-error-thread-${rotate}`;
      const resourceId = 'processor-error-resource';
      await newThread(memory, threadId, resourceId);
      const failing: InputProcessor = {
        id: 'failing-processor',
        processInputStep: async ({ rotateResponseMessageId }) => {
          if (rotate) rotateResponseMessageId?.();
          throw new Error('PROCESSOR_FAILURE');
        },
      };

      const { requests } = await runLoopScenario({
        engine,
        llm: getMock(),
        prompt: 'PROCESSOR_PROMPT',
        memory,
        threadId,
        resourceId,
        inputProcessors: [failing],
        fixtures: llm => {
          llm.on({ endpoint: 'chat' }, { content: 'unreachable' });
        },
      });

      expect(requests).toHaveLength(0);
      await expect
        .poll(async () => (await memory.recall({ threadId, resourceId })).messages.map(m => m.role))
        .toEqual(['user', 'assistant']);
      const { messages } = await memory.recall({ threadId, resourceId });
      expect(JSON.stringify(messages[0]?.content)).toContain('PROCESSOR_PROMPT');
      const parts = messages[1]?.content.parts ?? [];
      expect(parts).toHaveLength(1);
      expect(parts[0]).toMatchObject({ type: 'error' });
      expect(JSON.stringify(parts[0])).toContain('PROCESSOR_FAILURE');
    }
  });

  it('does not save error parts when an input processor trips a TripWire', async () => {
    const memory = new MockMemory();
    const threadId = 'tripwire-thread';
    const resourceId = 'tripwire-resource';
    await newThread(memory, threadId, resourceId);
    const tripwire: InputProcessor = {
      id: 'tripwire-processor',
      processInput: async ({ abort, messages }) => {
        abort('blocked');
        return messages;
      },
    };

    const { requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'TRIPWIRE_PROMPT',
      memory,
      threadId,
      resourceId,
      inputProcessors: [tripwire],
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: 'unreachable' });
      },
    });

    expect(requests).toHaveLength(0);
    const { messages } = await memory.recall({ threadId, resourceId });
    expect(messages.flatMap(m => m.content.parts ?? []).some(p => p.type === 'error')).toBe(false);
  });
});
