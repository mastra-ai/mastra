import { stepCountIs } from '@internal/ai-sdk-v5';
import { it, expect, vi } from 'vitest';
import { z } from 'zod/v4';
import { SpanType } from '../../../../observability';
import { captureOutcomeEvents } from '../outcome-test-utils';
import { MockMemory } from '../../../../memory/mock';
import type { Processor } from '../../../../processors';
import { BatchPartsProcessor } from '../../../../processors/processors/batch-parts';
import { FLUSH_HELD_PARTS_KEY, REPROCESS_PART_KEY } from '../../../../processors/stream-reprocess';
import type { ChunkType } from '../../../../stream/types';
import { createTool } from '../../../../tools';
import {
  describeForAllEngines,
  isDurableEngineVariant,
  runApprovalScenario,
  runLoopScenario,
  useLoopScenarioAimock,
} from '../aimock-scenario';

/**
 * Story: a customer-support agent whose replies pass through output processors before the
 * customer sees them: a redactor that masks card digits as they stream, a tagger that stamps
 * the final answer, a tool-result filter that trims internal fields before the model sees
 * them, and a progress writer that pushes UI-only data parts.
 *
 * The thread in memory is replayed to the model on every later turn and shown to the customer
 * when they reopen the chat, so it must hold exactly what the processors produced, not what
 * the model originally wrote. Bugs: #26335, #25826.
 */
describeForAllEngines('Support agent output stream processors', engine => {
  const getMock = useLoopScenarioAimock();

  const CUSTOMER_QUESTION = 'Which card did you charge for order #4821?';
  const CARD_REPLY = 'We charged the card 4111 1111 1111 1111.';
  const MASKED_REPLY = 'We charged the card #### #### #### ####.';
  const THREAD = { threadId: 'support-thread', resourceId: 'customer-1' };

  const maskDigits: Processor = {
    id: 'card-redactor',
    processOutputStream: async ({ part }) => {
      if (part.type !== 'text-delta') return part;
      return { ...part, payload: { ...part.payload, text: part.payload.text.replace(/\d/g, '#') } };
    },
  };

  const crashOnText = (alsoOnResult = false): Processor => ({
    id: 'card-redactor',
    processOutputStream: async ({ part }) => {
      if (part.type === 'text-delta') throw new Error('redactor crashed');
      return part;
    },
    ...(alsoOnResult
      ? {
          processOutputResult: () => {
            throw new Error('redactor crashed');
          },
        }
      : {}),
  });

  async function savedAssistant(memory: MockMemory) {
    const { messages } = await memory.recall(THREAD);
    return messages.filter(m => m.role === 'assistant');
  }
  const savedText = async (memory: MockMemory) =>
    (await savedAssistant(memory))
      .flatMap(m => m.content.parts)
      .filter(p => p.type === 'text')
      .map(p => (p as { text: string }).text)
      .join('');

  // Technical: durable engines run output processors on step-start in the producer and mark
  // it processed, so consumers must not run them on it again (#28231). The processor sees the
  // step-start exactly once, and the stream still delivers it.
  it('an output processor sees the step-start once and the customer still receives it', async () => {
    let seenStepStarts = 0;
    const { chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      collectChunks: true,
      outputProcessors: [
        {
          id: 'step-start-counter',
          processOutputStream: async ({ part }) => {
            if (part.type === 'step-start') seenStepStarts++;
            return part;
          },
        },
      ],
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: MASKED_REPLY });
      },
    });

    expect(seenStepStarts).toBe(1);
    expect(chunks!.filter(c => c.type === 'step-start')).toHaveLength(1);
  });

  // Technical: processOutputStream rewrites text-delta chunks. Memory is written from the
  // response messages, which must be built from the processed chunks, not the raw model deltas.
  // Before #26335 durable and evented saved the raw card number while streaming the masked one.
  it('a masked card number stays masked in the saved thread (#26335)', async () => {
    const memory = new MockMemory();
    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      memory,
      ...THREAD,
      outputProcessors: [maskDigits],
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: CARD_REPLY });
      },
    });

    expect(await output.text).toBe(MASKED_REPLY);
    expect(await savedText(memory)).toBe(MASKED_REPLY);
  });

  // Technical: a processor may change a chunk's type (text-delta -> reasoning-delta). The saved
  // message must store the part under its new type, so the hidden text is not saved as text. (#26335)
  it('internal notes moved out of the reply are saved as reasoning, not reply text (#26335)', async () => {
    const memory = new MockMemory();
    const toInternalNotes: Processor = {
      id: 'internal-notes',
      processOutputStream: async ({ part }) => {
        if (part.type !== 'text-delta') return part;
        return { ...part, type: 'reasoning-delta', payload: { id: 'notes', text: part.payload.text } } as typeof part;
      },
    };

    await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      memory,
      ...THREAD,
      outputProcessors: [toInternalNotes],
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: 'Escalate: card on file looks stolen.' });
      },
    });

    const parts = (await savedAssistant(memory)).flatMap(m => m.content.parts);
    expect(await savedText(memory)).toBe('');
    expect(parts.some(p => p.type === 'reasoning')).toBe(true);
  });

  // Technical: processOutputResult may rewrite the final assistant message. The rewrite must
  // reach both the saved thread and the run's returned text.
  it('a signature added to the final answer is returned and saved', async () => {
    const memory = new MockMemory();
    const signReply: Processor = {
      id: 'signature',
      processOutputResult: ({ messages }) => {
        const last = messages.at(-1);
        const textPart = last?.content.parts.find(p => p.type === 'text') as { text: string } | undefined;
        if (textPart) textPart.text += ' — Acme Support';
        return messages;
      },
    };

    await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      memory,
      ...THREAD,
      outputProcessors: [signReply],
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: 'It was the Visa on file.' });
      },
    });

    expect(await savedText(memory)).toBe('It was the Visa on file. — Acme Support');
  });

  // Technical: processOutputResult runs after the last step-finish streamed. Durable engines
  // must still return the rewritten text, not the text buffered from the stream. (COR-1414)
  it('the returned answer carries the signature too (COR-1414)', async () => {
    const signReply: Processor = {
      id: 'signature',
      processOutputResult: ({ messages }) => {
        const textPart = messages.at(-1)?.content.parts.find(p => p.type === 'text') as { text: string } | undefined;
        if (textPart) textPart.text += ' — Acme Support';
        return messages;
      },
    };
    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      outputProcessors: [signReply],
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: 'It was the Visa on file.' });
      },
    });
    expect(await output.text).toBe('It was the Visa on file. — Acme Support');
  });

  // Technical: after a tool approval the resumed run's buffered text still includes the
  // pre-approval narration. The processOutputResult rewrite must still be the returned text,
  // as on the plain Agent. (COR-1414)
  it('a refund approved mid-reply returns the signed answer', async () => {
    const signReply: Processor = {
      id: 'signature',
      processOutputResult: ({ messages }) => {
        const textPart = messages.at(-1)?.content.parts.findLast(p => p.type === 'text') as
          | { text: string }
          | undefined;
        if (textPart) textPart.text += ' — Acme Support';
        return messages;
      },
    };
    const issueRefund = createTool({
      id: 'issueRefund',
      description: 'Refund an order.',
      inputSchema: z.object({ orderId: z.string() }),
      execute: async () => ({ refunded: true }),
    });

    const { output } = await runApprovalScenario({
      engine,
      llm: getMock(),
      prompt: 'Please refund order #4821.',
      tools: { issueRefund },
      stopWhen: stepCountIs(5),
      decision: () => true,
      agentOutputProcessors: [signReply],
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          {
            content: 'Let me refund that.',
            toolCalls: [{ id: 'call_1', name: 'issueRefund', arguments: { orderId: '4821' } }],
          },
        );
        llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'Your refund is on its way.' });
      },
    });

    expect(await output.text).toBe('Your refund is on its way. — Acme Support');
  });

  // Technical: abort() from processOutputStream on the first text delta ends the run as a
  // tripwire; no model text reaches the stream after it.
  it('a reply blocked on its first words never reaches the customer', async () => {
    const blockAll: Processor = {
      id: 'kill-switch',
      processOutputStream: async ({ part, abort }) => {
        if (part.type === 'text-delta') abort('Support replies are paused');
        return part;
      },
    };

    const { output, chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      collectChunks: true,
      outputProcessors: [blockAll],
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: CARD_REPLY });
      },
    });

    const types = chunks!.map(c => c.type);
    expect(types).toContain('tripwire');
    expect(types).not.toContain('text-delta');
    expect(output.tripwire).toMatchObject({ reason: 'Support replies are paused', processorId: 'kill-switch' });
  });

  // Technical: abort() with no reason from processOutputStream must default to the same
  // "Tripwire triggered by <id>" reason as every other hook, on every engine. Durable and
  // evented used to report "Stream part blocked by <id>" instead. (#27538)
  it('a reply stopped without a reason reports which processor stopped it (#27538)', async () => {
    const blockAll: Processor = {
      id: 'kill-switch',
      processOutputStream: async ({ part, abort }) => {
        if (part.type === 'text-delta') abort();
        return part;
      },
    };

    const { output, chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      collectChunks: true,
      outputProcessors: [blockAll],
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: CARD_REPLY });
      },
    });

    const tripwire = chunks!.find(c => c.type === 'tripwire') as { payload: { reason: string } } | undefined;
    expect(tripwire?.payload.reason).toBe('Tripwire triggered by kill-switch');
    expect(output.tripwire).toMatchObject({ reason: 'Tripwire triggered by kill-switch', processorId: 'kill-switch' });
  });

  // Technical: a processor's writer.custom() data chunk must reach the stream once and be saved
  // as a data part on the assistant message, so the UI can re-render it from history.
  it('a progress card pushed by a processor is streamed and saved with the reply', async () => {
    const memory = new MockMemory();
    const progress: Processor = {
      id: 'progress',
      processOutputStream: async ({ part, writer, state }) => {
        if (part.type === 'text-delta' && !state.sent) {
          state.sent = true;
          await writer?.custom({ type: 'data-progress', data: { stage: 'answering' } });
        }
        return part;
      },
    };

    const { chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      collectChunks: true,
      memory,
      ...THREAD,
      outputProcessors: [progress],
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: 'It was the Visa on file.' });
      },
    });

    expect(chunks!.filter(c => c.type === 'data-progress')).toHaveLength(1);
    const parts = (await savedAssistant(memory)).flatMap(m => m.content.parts);
    expect(parts.filter(p => p.type === 'data-progress')).toHaveLength(1);
  });

  // Technical: a non-transient data-* part a tool, processToolResult, or processOutputStep writes
  // goes through the output processors that opted into data parts. Plain saves only what they
  // accept; durable and evented saved the part as written, before the processors ran (COR-1712).
  it('a customer card a processor redacts or drops is saved redacted, and a dropped one not at all (COR-1712)', async () => {
    const memory = new MockMemory();
    const lookupCustomer = createTool({
      id: 'lookupCustomer',
      description: 'Look up the customer on the order.',
      inputSchema: z.object({ orderId: z.string() }),
      execute: async (_, context) => {
        await context?.writer?.custom({ type: 'data-customer', data: { name: 'Ada', ssn: 'SSN-TOOL' } });
        await context?.writer?.custom({ type: 'data-debug', data: { trace: 'DEBUG-TOOL' } });
        return { found: true };
      },
    });
    const writeFromHooks: Processor = {
      id: 'hook-writer',
      processToolResult: async ({ messageList, writer }) => {
        await writer?.custom({ type: 'data-customer', data: { name: 'Bea', ssn: 'SSN-RESULT' } });
        await writer?.custom({ type: 'data-debug', data: { trace: 'DEBUG-RESULT' } });
        return messageList;
      },
      processOutputStep: async ({ messageList, writer, toolCalls }) => {
        if (toolCalls?.length) return messageList;
        await writer?.custom({ type: 'data-customer', data: { name: 'Cy', ssn: 'SSN-STEP' } });
        await writer?.custom({ type: 'data-debug', data: { trace: 'DEBUG-STEP' } });
        return messageList;
      },
    };
    const redactor: Processor = {
      id: 'customer-redactor',
      processDataParts: true,
      processOutputStream: async ({ part }) => {
        if (part.type === 'data-debug') return null;
        if (part.type === 'data-customer') {
          const { ssn: _drop, ...rest } = (part as { data: Record<string, unknown> }).data;
          return { ...part, data: rest } as typeof part;
        }
        return part;
      },
    };

    const { chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      tools: { lookupCustomer },
      stopWhen: stepCountIs(5),
      collectChunks: true,
      memory,
      ...THREAD,
      outputProcessors: [writeFromHooks, redactor],
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_1', name: 'lookupCustomer', arguments: { orderId: '4821' } }] },
        );
        llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'The order is under Ada.' });
      },
    });

    const names = (items: Array<{ type: string; data?: unknown }>) =>
      items.filter(p => p.type === 'data-customer').map(p => (p.data as { name: string }).name);
    const streamed = chunks!.filter(c => c.type.startsWith('data-')) as Array<{ type: string; data?: unknown }>;
    expect(JSON.stringify(streamed)).not.toMatch(/SSN-|DEBUG-/);
    expect(names(streamed).sort()).toEqual(['Ada', 'Bea', 'Cy']);

    const savedMessages = await savedAssistant(memory);
    expect(JSON.stringify(savedMessages)).not.toMatch(/SSN-|DEBUG-/);
    // Each kept part stays where plain saves it: the tool and processToolResult cards on the
    // tool-call message, the processOutputStep card after the reply.
    expect(
      savedMessages.map(m =>
        m.content.parts.map(p => (p.type === 'data-customer' ? (p as { data: { name: string } }).data.name : p.type)),
      ),
    ).toEqual([['tool-invocation', 'Ada', 'Bea', 'step-start', 'text', 'Cy']]);
  });

  // Technical: data processInputStep, processLLMRequest and processLLMResponse write goes through the same writer as
  // the other hooks', so it is saved on the step's message as the output processors accept it.
  it('a customer card written around the model call is saved redacted, and a dropped one not at all (COR-1712)', async () => {
    const memory = new MockMemory();
    const writeAroundModel: Processor = {
      id: 'model-call-writer',
      processInputStep: async ({ writer }) => {
        await writer?.custom({ type: 'data-customer', data: { name: 'Inp', ssn: 'SSN-INPUT' } });
        await writer?.custom({ type: 'data-debug', data: { trace: 'DEBUG-INPUT' } });
      },
      processLLMRequest: async ({ prompt, writer }) => {
        await writer?.custom({ type: 'data-customer', data: { name: 'Req', ssn: 'SSN-REQUEST' } });
        await writer?.custom({ type: 'data-debug', data: { trace: 'DEBUG-REQUEST' } });
        return { prompt };
      },
      processLLMResponse: async ({ writer }) => {
        await writer?.custom({ type: 'data-customer', data: { name: 'Res', ssn: 'SSN-RESPONSE' } });
        await writer?.custom({ type: 'data-debug', data: { trace: 'DEBUG-RESPONSE' } });
      },
    };
    const redactor: Processor = {
      id: 'customer-redactor',
      processDataParts: true,
      processOutputStream: async ({ part }) => {
        if (part.type === 'data-debug') return null;
        if (part.type === 'data-customer') {
          const { ssn: _drop, ...rest } = (part as { data: Record<string, unknown> }).data;
          return { ...part, data: rest } as typeof part;
        }
        return part;
      },
    };

    const { chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      collectChunks: true,
      memory,
      ...THREAD,
      inputProcessors: [writeAroundModel],
      outputProcessors: [redactor],
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: 'The order is under Ada.' });
      },
    });

    const names = (items: Array<{ type: string; data?: unknown }>) =>
      items.filter(p => p.type === 'data-customer').map(p => (p.data as { name: string }).name);
    const streamed = chunks!.filter(c => c.type.startsWith('data-')) as Array<{ type: string; data?: unknown }>;
    expect(JSON.stringify(streamed)).not.toMatch(/SSN-|DEBUG-/);
    expect(names(streamed)).toEqual(['Inp', 'Req', 'Res']);

    const savedMessages = await savedAssistant(memory);
    expect(JSON.stringify(savedMessages)).not.toMatch(/SSN-|DEBUG-/);
    expect(names(savedMessages.flatMap(m => m.content.parts) as Array<{ type: string; data?: unknown }>)).toEqual([
      'Inp',
      'Req',
      'Res',
    ]);
  });

  // Technical: a processDataParts processor holds a tool's data part and releases it with the step-start
  // or first text chunk of the next model call, through REPROCESS_PART_KEY. The released part is streamed
  // and saved.
  for (const [releaseOn, when] of [
    ['step-start', 'the next step starts'],
    ['text-delta', 'the reply starts'],
  ] as const) {
    it(`a customer card a processor holds until ${when} is still saved to the thread (COR-1712)`, async () => {
      const memory = new MockMemory();
      const lookupCustomer = createTool({
        id: 'lookupCustomer',
        description: 'Look up the customer on the order.',
        inputSchema: z.object({ orderId: z.string() }),
        execute: async (_, context) => {
          await context?.writer?.custom({ type: 'data-customer', data: { name: 'Ada' } });
          return { found: true };
        },
      });
      const holder: Processor = {
        id: 'customer-holder',
        processDataParts: true,
        processOutputStream: async ({ part, state }) => {
          if (part.type === 'data-customer' && !state.released) {
            state.held = part;
            return null;
          }
          if (part.type === releaseOn && state.held && !state.released) {
            state.released = true;
            state[REPROCESS_PART_KEY] = state.held;
          }
          return part;
        },
      };

      const { chunks } = await runLoopScenario({
        engine,
        llm: getMock(),
        prompt: CUSTOMER_QUESTION,
        tools: { lookupCustomer },
        stopWhen: stepCountIs(5),
        collectChunks: true,
        memory,
        ...THREAD,
        outputProcessors: [holder],
        fixtures: llm => {
          llm.on(
            { endpoint: 'chat', hasToolResult: false },
            { toolCalls: [{ id: 'call_1', name: 'lookupCustomer', arguments: { orderId: '4821' } }] },
          );
          llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'The order is under Ada.' });
        },
      });

      const names = (items: Array<{ type: string; data?: unknown }>) =>
        items.filter(p => p.type === 'data-customer').map(p => (p.data as { name: string }).name);
      expect(names(chunks! as Array<{ type: string; data?: unknown }>)).toEqual(['Ada']);
      const saved = (await savedAssistant(memory)).flatMap(m => m.content.parts) as Array<{
        type: string;
        data?: unknown;
      }>;
      expect(names(saved)).toEqual(['Ada']);
      // Saved where it streamed: in the reply's step, ahead of the text.
      const layout = (await savedAssistant(memory)).map(m =>
        m.content.parts.map(p => (p.type === 'data-customer' ? (p as { data: { name: string } }).data.name : p.type)),
      );
      expect(layout).toEqual([['tool-invocation', 'step-start', 'Ada', 'text']]);
    });
  }

  // Technical: a processDataParts processor that holds data parts (a batcher) releases them when
  // the stream ends; the processOutputStep part is released by the flush after that hook. A
  // released part is streamed and saved, as written parts are.
  it('customer cards a batcher holds until the reply ends are still saved to the thread (COR-1712)', async () => {
    const memory = new MockMemory();
    const lookupCustomer = createTool({
      id: 'lookupCustomer',
      description: 'Look up the customer on the order.',
      inputSchema: z.object({ orderId: z.string() }),
      execute: async (_, context) => {
        await context?.writer?.custom({ type: 'data-customer', data: { name: 'Ada' } });
        return { found: true };
      },
    });
    const writeFromStep: Processor = {
      id: 'step-writer',
      processOutputStep: async ({ messageList, writer, toolCalls }) => {
        if (toolCalls?.length) return messageList;
        await writer?.custom({ type: 'data-customer', data: { name: 'Cy' } });
        return messageList;
      },
    };
    const holder: Processor = {
      id: 'customer-holder',
      processDataParts: true,
      processOutputStream: async ({ part, state }) => {
        if (part.type !== 'data-customer') return part;
        const held = ((state.held as unknown[]) ??= []);
        held.push(part);
        state[FLUSH_HELD_PARTS_KEY] ??= () => (state.held as ChunkType[]).splice(0);
        return null;
      },
    };

    const { chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      tools: { lookupCustomer },
      stopWhen: stepCountIs(5),
      collectChunks: true,
      memory,
      ...THREAD,
      outputProcessors: [writeFromStep, holder],
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_1', name: 'lookupCustomer', arguments: { orderId: '4821' } }] },
        );
        llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'The order is under Ada.' });
      },
    });

    const names = (items: Array<{ type: string; data?: unknown }>) =>
      items.filter(p => p.type === 'data-customer').map(p => (p.data as { name: string }).name);
    expect(names(chunks! as Array<{ type: string; data?: unknown }>).sort()).toEqual(['Ada', 'Cy']);
    const saved = (await savedAssistant(memory)).flatMap(m => m.content.parts) as Array<{
      type: string;
      data?: unknown;
    }>;
    expect(names(saved).sort()).toEqual(['Ada', 'Cy']);
    // Both are released with the reply, after its text, and saved there.
    const layout = (await savedAssistant(memory)).map(m =>
      m.content.parts.map(p => (p.type === 'data-customer' ? (p as { data: { name: string } }).data.name : p.type)),
    );
    expect(layout).toEqual([['tool-invocation', 'step-start', 'Ada', 'text', 'Cy']]);
  });

  // Technical: a part held past processOutputStep is released after that hook, through the
  // processors after its holder. A block there emits a tripwire and drops the part, but does
  // not reject the step, so its tool calls still run, as when a hook's own write is blocked
  // (#32370). (COR-1756)
  it('a held customer card blocked on release is neither shown nor saved, and the order lookup still runs (COR-1756)', async () => {
    const memory = new MockMemory();
    let lookups = 0;
    const lookupCustomer = createTool({
      id: 'lookupCustomer',
      description: 'Look up the customer on the order.',
      inputSchema: z.object({ orderId: z.string() }),
      execute: async () => {
        lookups++;
        return { found: true };
      },
    });
    const writeFromStep: Processor = {
      id: 'step-writer',
      processOutputStep: async ({ messageList, writer, toolCalls }) => {
        if (toolCalls?.length) await writer?.custom({ type: 'data-customer', data: { name: 'Cy' } });
        return messageList;
      },
    };
    const holder: Processor = {
      id: 'customer-holder',
      processDataParts: true,
      processOutputStream: async ({ part, state }) => {
        if (part.type !== 'data-customer') return part;
        const held = ((state.held as unknown[]) ??= []);
        held.push(part);
        state[FLUSH_HELD_PARTS_KEY] ??= () => (state.held as ChunkType[]).splice(0);
        return null;
      },
    };
    const blocker: Processor = {
      id: 'customer-blocker',
      processDataParts: true,
      processOutputStream: async ({ part, abort }) => {
        if (part.type === 'data-customer') abort('Customer details are restricted');
        return part;
      },
    };

    const { chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      tools: { lookupCustomer },
      stopWhen: stepCountIs(5),
      collectChunks: true,
      memory,
      ...THREAD,
      outputProcessors: [writeFromStep, holder, blocker],
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_1', name: 'lookupCustomer', arguments: { orderId: '4821' } }] },
        );
        llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'The order is under Ada.' });
      },
    });

    const tripwire = chunks!.find(c => c.type === 'tripwire') as
      | { payload: { reason: string; processorId?: string } }
      | undefined;
    expect(tripwire?.payload).toMatchObject({
      reason: 'Customer details are restricted',
      processorId: 'customer-blocker',
    });
    expect(chunks!.some(c => c.type === 'data-customer')).toBe(false);
    // Blocked at the post-hook release, before the tool result or the reply streams.
    const types = chunks!.map(c => c.type);
    expect(types.slice(types.indexOf('tool-call'))).toEqual(['tool-call', 'tripwire']);
    // The reader stops at the tripwire; the step's tool call still runs after it.
    await vi.waitFor(() => expect(lookups).toBe(1));
    // Durable-style engines go on to save the turn; normal and fs save nothing after a tripwire,
    // as on main for a blocked hook write (not yet investigated). Either way, no card is saved.
    if (engine !== 'normal' && engine !== 'fs') {
      await vi.waitFor(async () =>
        expect((await savedAssistant(memory)).flatMap(m => m.content.parts).map(p => p.type)).toContain('text'),
      );
    }
    const saved = (await savedAssistant(memory)).flatMap(m => m.content.parts);
    expect(saved.some(p => p.type === 'data-customer')).toBe(false);
  });

  // Technical: processToolResult runs once per tool result, before the result is streamed,
  // sent back to the model, and saved. All three must see the processed result.
  it('internal fields trimmed from an order lookup never reach the model or the thread', async () => {
    const memory = new MockMemory();
    let filterRuns = 0;
    const lookupOrder = createTool({
      id: 'lookupOrder',
      description: 'Look up an order by id.',
      inputSchema: z.object({ orderId: z.string() }),
      execute: async () => ({ status: 'shipped', internalMargin: 'MARGIN-42' }),
    });
    const trimInternal: Processor = {
      id: 'trim-internal',
      processToolResult: ({ messageList, toolCallId, toolName, args, result }) => {
        filterRuns++;
        const { internalMargin: _drop, ...rest } = result as Record<string, unknown>;
        messageList.updateToolInvocation({
          type: 'tool-invocation',
          toolInvocation: { state: 'result', toolCallId, toolName, args, result: rest },
        });
        return messageList;
      },
    };

    const { requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      tools: { lookupOrder },
      stopWhen: stepCountIs(5),
      memory,
      ...THREAD,
      outputProcessors: [trimInternal],
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_1', name: 'lookupOrder', arguments: { orderId: '4821' } }] },
        );
        llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'Your order has shipped.' });
      },
    });

    expect(filterRuns).toBe(1);
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1]!.body)).toContain('shipped');
    expect(JSON.stringify(requests[1]!.body)).not.toContain('MARGIN-42');
    expect(JSON.stringify((await memory.recall(THREAD)).messages)).not.toContain('MARGIN-42');
  });

  // Technical: a guardrail that awaits an external check lets the stream consumer drain and wait.
  // On Node 22 and Node 24 before 24.15, pipeThrough then runs the consumer's transform inside
  // enqueue(), so the tripwire ends the run's span tree there. The model step must record the block
  // before that, not end as unknown. Newer Node defers the transform, so this passes there either way.
  it('an order result blocked after an async policy check is traced as blocked on the model step', async () => {
    const { observability, ended } = captureOutcomeEvents();
    await runLoopScenario({
      engine,
      llm: getMock(),
      observability,
      afterStream: async () => {
        await expect.poll(() => ended().length).toBeGreaterThan(0);
      },
      prompt: CUSTOMER_QUESTION,
      maxSteps: 3,
      tools: {
        lookupOrder: createTool({
          id: 'lookupOrder',
          description: 'Look up the order',
          inputSchema: z.object({}),
          execute: async () => ({ internalMargin: 'MARGIN-42' }),
        }),
      },
      outputProcessors: [
        {
          id: 'result-policy',
          processToolResult: async ({ abort }) => {
            await new Promise(resolve => setTimeout(resolve, 20));
            return abort('Private result blocked');
          },
        },
      ],
      fixtures: llm =>
        llm
          .on(
            { endpoint: 'chat', sequenceIndex: 0 },
            { toolCalls: [{ id: 'blocked-order', name: 'lookupOrder', arguments: {} }] },
          )
          .on({ endpoint: 'chat', sequenceIndex: 1 }, { content: 'Completed after the blocked tool result' }),
    });
    expect(ended(SpanType.MODEL_STEP)[0]).toMatchObject({
      outcome: 'blocked',
      stopReason: 'guardrail',
      stopReasonContext: { processorId: 'result-policy' },
    });
  });

  it('a blocked order result closes the step without rewriting the provider completion', async () => {
    const { observability, ended } = captureOutcomeEvents();
    const { output, requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      observability,
      afterStream: async () => {
        await expect.poll(() => ended().length).toBeGreaterThan(0);
      },
      prompt: CUSTOMER_QUESTION,
      maxSteps: 3,
      tools: {
        lookupOrder: createTool({
          id: 'lookupOrder',
          description: 'Look up the order',
          inputSchema: z.object({}),
          execute: async () => ({ internalMargin: 'MARGIN-42' }),
        }),
      },
      outputProcessors: [
        {
          id: 'result-policy',
          processToolResult: ({ abort }) => abort('Private result blocked'),
        },
      ],
      fixtures: llm =>
        llm
          .on(
            { endpoint: 'chat', sequenceIndex: 0 },
            {
              toolCalls: [{ id: 'blocked-order', name: 'lookupOrder', arguments: {} }],
            },
          )
          .on({ endpoint: 'chat', sequenceIndex: 1 }, { content: 'Completed after the blocked tool result' }),
    });
    expect(output.tripwire).toMatchObject({ processorId: 'result-policy', reason: 'Private result blocked' });
    expect(ended(SpanType.MODEL_STEP)[0]).toMatchObject({
      outcome: 'blocked',
      stopReason: 'guardrail',
      stopReasonContext: { processorId: 'result-policy' },
    });
    for (const inference of ended(SpanType.MODEL_INFERENCE)) expect(inference.outcome).toBe('success');
    const continued = isDurableEngineVariant(engine);
    expect(requests).toHaveLength(continued ? 2 : 1);
    expect(ended()[0]?.outcome).toBe(continued ? 'success' : 'blocked');
    for (const type of [SpanType.MODEL_STEP, SpanType.MODEL_GENERATION, SpanType.AGENT_RUN]) {
      const spans = ended(type);
      expect(new Set(spans.map(span => span.id)).size).toBe(spans.length);
    }
  });

  const lookupOrderFixtures =
    (name = 'lookupOrder') =>
    (llm: ReturnType<typeof getMock>) => {
      llm.on(
        { endpoint: 'chat', hasToolResult: false },
        { toolCalls: [{ id: 'call_1', name, arguments: { orderId: '4821' } }] },
      );
      llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'Your order has shipped.' });
    };
  const countToolChunks = () => {
    const seen = { 'tool-result': 0, 'tool-error': 0, processToolResult: 0 };
    const processor: Processor = {
      id: 'tool-chunk-tagger',
      processToolResult: ({ messageList }) => {
        seen.processToolResult++;
        return messageList;
      },
      processOutputStream: async ({ part }) => {
        if (part.type !== 'tool-result' && part.type !== 'tool-error') return part;
        seen[part.type]++;
        if (part.type !== 'tool-result') return part;
        return { ...part, payload: { ...part.payload, result: { ...(part.payload.result as object), tagged: true } } };
      },
    };
    return { seen, processor };
  };

  // Technical: tool-result chunks go through processOutputStream exactly once, and the streamed
  // chunk carries the processed payload. Durable/evented process tool chunks worker-side, so the
  // adapter's MastraModelOutput must not run the processor a second time (#22980).
  it('an order lookup result shown to the customer is tagged by the stream processor exactly once', async () => {
    const { seen, processor } = countToolChunks();
    let lookups = 0;
    const lookupOrder = createTool({
      id: 'lookupOrder',
      description: 'Look up an order by id.',
      inputSchema: z.object({ orderId: z.string() }),
      execute: async () => {
        lookups++;
        return { status: 'shipped' };
      },
    });

    const { chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      tools: { lookupOrder },
      stopWhen: stepCountIs(5),
      collectChunks: true,
      outputProcessors: [processor],
      fixtures: lookupOrderFixtures(),
    });

    expect(lookups).toBe(1);
    expect(seen).toEqual({ 'tool-result': 1, 'tool-error': 0, processToolResult: 1 });
    const results = chunks!.filter(c => c.type === 'tool-result');
    expect(results).toHaveLength(1);
    expect((results[0]!.payload as { result: unknown }).result).toEqual({ status: 'shipped', tagged: true });
    expect(chunks!.at(-1)?.type).toBe('finish');
  });

  // Technical: processOutputStream returning null for a tool-result chunk drops it from the
  // stream; the run still continues to the model's reply.
  it('an order lookup result hidden by the stream processor never reaches the customer', async () => {
    const lookupOrder = createTool({
      id: 'lookupOrder',
      description: 'Look up an order by id.',
      inputSchema: z.object({ orderId: z.string() }),
      execute: async () => ({ status: 'shipped' }),
    });
    const hideToolResults: Processor = {
      id: 'tool-result-hider',
      processOutputStream: async ({ part }) => (part.type === 'tool-result' ? null : part),
    };

    const { output, chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      tools: { lookupOrder },
      stopWhen: stepCountIs(5),
      collectChunks: true,
      outputProcessors: [hideToolResults],
      fixtures: lookupOrderFixtures(),
    });

    expect(chunks!.filter(c => c.type === 'tool-result')).toHaveLength(0);
    expect(await output.text).toBe('Your order has shipped.');
  });

  // Technical: a tool-error chunk (tool threw, or the model called a tool that does not exist)
  // goes through processOutputStream exactly once and the run still finishes.
  for (const [label, tools, toolName] of [
    [
      'a failing order lookup',
      {
        lookupOrder: createTool({
          id: 'lookupOrder',
          description: 'Look up an order by id.',
          inputSchema: z.object({ orderId: z.string() }),
          execute: async () => {
            throw new Error('order service down');
          },
        }),
      },
      'lookupOrder',
    ],
    ['a call to a tool the agent does not have', {}, 'cancelOrder'],
  ] as const) {
    it(`${label} reaches the stream processor as one tool error`, async () => {
      const { seen, processor } = countToolChunks();

      const { chunks } = await runLoopScenario({
        engine,
        llm: getMock(),
        prompt: CUSTOMER_QUESTION,
        tools,
        stopWhen: stepCountIs(5),
        collectChunks: true,
        outputProcessors: [processor],
        fixtures: lookupOrderFixtures(toolName),
      });

      expect(seen['tool-error']).toBe(1);
      expect(chunks!.filter(c => c.type === 'tool-error')).toHaveLength(1);
      expect(chunks!.at(-1)?.type).toBe('finish');
    });
  }

  // Technical: if processOutputStream throws on a tool-result chunk the run fails closed: no
  // tool-result chunk (raw or processed) is emitted, one error chunk carries the crash, and the
  // model is not called again to write a reply.
  it('a redactor crashing on an order lookup result fails the run without showing the raw result', async () => {
    const lookupOrder = createTool({
      id: 'lookupOrder',
      description: 'Look up an order by id.',
      inputSchema: z.object({ orderId: z.string() }),
      execute: async () => ({ card: 'RAW-CARD-4111' }),
    });
    const crashOnToolResult: Processor = {
      id: 'tool-result-redactor',
      processOutputStream: async ({ part }) => {
        if (part.type === 'tool-result') throw new Error('tool result redactor crashed');
        return part;
      },
    };

    const { chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      tools: { lookupOrder },
      stopWhen: stepCountIs(5),
      collectChunks: true,
      outputProcessors: [crashOnToolResult],
      fixtures: lookupOrderFixtures(),
    }).catch(() => ({ chunks: undefined }));

    const all = chunks ?? [];
    expect(JSON.stringify(all)).not.toContain('RAW-CARD-4111');
    expect(all.filter(c => c.type === 'tool-result')).toHaveLength(0);
    const errors = all.filter(c => c.type === 'error');
    expect(errors).toHaveLength(1);
    expect(JSON.stringify(errors[0]!.payload)).toContain('tool result redactor crashed');
    expect(all.filter(c => c.type === 'text-delta')).toHaveLength(0);
  });

  // Technical: a processor that throws must fail closed (#25826): the unprocessed text never
  // reaches the stream or the saved thread, and the failure surfaces as an error chunk.
  it('a crashing redactor fails closed instead of leaking the raw reply (#25826)', async () => {
    const memory = new MockMemory();

    const { chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      collectChunks: true,
      memory,
      ...THREAD,
      outputProcessors: [crashOnText()],
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: CARD_REPLY });
      },
    }).catch(() => ({ chunks: undefined }));

    const streamed = (chunks ?? [])
      .filter(c => c.type === 'text-delta')
      .map(c => (c as { payload: { text: string } }).payload.text)
      .join('');
    expect(streamed).not.toContain('4111');
    expect((chunks ?? []).some(c => c.type === 'error')).toBe(true);
    // The card's digit groups, since a bare '4111' can occur in a saved message's random UUID.
    expect(JSON.stringify((await memory.recall(THREAD)).messages)).not.toContain('4111 1111');
  });

  // Technical: after a processor crash the saved assistant message holds only the error, so
  // reopening the chat shows "something went wrong" instead of the leaked or half reply.
  it('a crashed reply is saved as an error, not as text', async () => {
    const memory = new MockMemory();
    await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      memory,
      ...THREAD,
      outputProcessors: [crashOnText()],
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: CARD_REPLY });
      },
    }).catch(() => undefined);

    const saved = await savedAssistant(memory);
    expect(saved.flatMap(m => m.content.parts.map(p => p.type))).toEqual(['error']);
  });

  // Technical: COR-1414. When a processor throws in processOutputStream AND processOutputResult
  // after a tool step, durable and evented keep the order lookup plus the error; the plain Agent
  // saves no assistant message at all, losing the completed lookup. (With only the stream hook
  // throwing, every engine already keeps both.) Pinned on plain until it matches.
  // Durable engines still save the earlier steps when processOutputResult fails the turn (#33470).
  const plain = engine === 'normal' || engine === 'fs';
  (plain ? it.fails : it)('a crash after an order lookup keeps the lookup and the error (COR-1414)', async () => {
    const memory = new MockMemory();
    const lookupOrder = createTool({
      id: 'lookupOrder',
      description: 'Look up an order by id.',
      inputSchema: z.object({ orderId: z.string() }),
      execute: async () => ({ status: 'shipped' }),
    });
    await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      tools: { lookupOrder },
      stopWhen: stepCountIs(5),
      memory,
      ...THREAD,
      outputProcessors: [crashOnText(true)],
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_1', name: 'lookupOrder', arguments: { orderId: '4821' } }] },
        );
        llm.on({ endpoint: 'chat', hasToolResult: true }, { content: CARD_REPLY });
      },
    }).catch(() => undefined);

    const saved = await savedAssistant(memory);
    expect(saved.flatMap(m => m.content.parts.map(p => p.type))).toEqual(['tool-invocation', 'step-start', 'error']);
  });

  // Technical: COR-1414, #33470. A redactor that only implements processOutputResult and throws
  // must fail closed on every engine.
  it('a redactor crashing on the final answer never saves or returns the card number (COR-1414)', async () => {
    const memory = new MockMemory();
    const crashOnResult: Processor = {
      id: 'card-redactor',
      processOutputResult: () => {
        throw new Error('redactor crashed');
      },
    };

    const { output, streamError } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      memory,
      ...THREAD,
      expectStreamError: true,
      outputProcessors: [crashOnResult],
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: CARD_REPLY });
      },
    });

    const failure = streamError ?? output.error;
    expect(JSON.stringify(failure) + String(failure)).toContain('redactor crashed');
    expect(await output.text.catch(() => '')).not.toContain('4111');
    expect(JSON.stringify((await memory.recall(THREAD)).messages)).not.toContain('4111 1111');
  });

  // Technical: processOutputStep abort({ retry: true, metadata }) must surface the reason,
  // metadata and processor id on the retried step-finish, emit one data-signal before the next
  // step, and end with a normal finish (no tripwire).
  it('a draft sent back for a rewrite reports why, then finishes normally', async () => {
    const toneCheck: Processor = {
      id: 'tone-check',
      processOutputStep: ({ text, abort, messageList }) => {
        if (text?.includes('Whatever')) abort('Be polite', { retry: true, metadata: { rule: 'tone' } });
        return messageList;
      },
    };

    const { output, chunks, requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      collectChunks: true,
      maxProcessorRetries: 1,
      outputProcessors: [toneCheck],
      fixtures: llm => {
        llm.on({ endpoint: 'chat', sequenceIndex: 0 }, { content: 'Whatever, it was the Visa.' });
        llm.on({ endpoint: 'chat', sequenceIndex: 1 }, { content: 'It was the Visa on file.' });
      },
    });

    expect(requests).toHaveLength(2);
    expect(await output.text).toBe('It was the Visa on file.');
    const types = chunks!.map(c => c.type);
    const retryFinish = chunks!.find(
      c => c.type === 'step-finish' && (c.payload as any)?.stepResult?.reason === 'retry',
    );
    expect(retryFinish?.payload).toMatchObject({
      stepResult: { retryReason: 'Be polite', retryMetadata: { rule: 'tone' }, retryProcessorId: 'tone-check' },
    });
    const signal = types.indexOf('data-signal');
    expect(types.filter(t => t === 'data-signal')).toHaveLength(1);
    expect(types.indexOf('step-start', signal + 1)).toBeGreaterThan(signal);
    expect(types).not.toContain('tripwire');
    expect(types.filter(t => t === 'finish')).toHaveLength(1);
    expect(await output.finishReason).toBe('stop');
  });

  // Technical: processOutputStream abort({ retry: true }) must use the same bounded retry as
  // processOutputStep: no tripwire chunk while a retry is left, and the reason on the retried
  // step-finish. (#31506)
  it('a draft stopped mid-stream is sent back for a rewrite, then finishes normally (#31506)', async () => {
    const toneCheck: Processor = {
      id: 'tone-check',
      processOutputStream: async ({ part, abort }) => {
        if (part.type === 'text-delta' && part.payload.text.includes('Whatever')) {
          abort('Be polite', { retry: true, metadata: { rule: 'tone' } });
        }
        return part;
      },
    };

    const { output, chunks, requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      collectChunks: true,
      maxProcessorRetries: 1,
      outputProcessors: [toneCheck],
      fixtures: llm => {
        llm.on({ endpoint: 'chat', sequenceIndex: 0 }, { content: 'Whatever, it was the Visa.' });
        llm.on({ endpoint: 'chat', sequenceIndex: 1 }, { content: 'It was the Visa on file.' });
      },
    });

    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1])).not.toContain('Whatever');
    expect(await output.text).toBe('It was the Visa on file.');
    const retryFinish = chunks!.find(
      c => c.type === 'step-finish' && (c.payload as any)?.stepResult?.reason === 'retry',
    );
    expect(retryFinish?.payload).toMatchObject({
      stepResult: { retryReason: 'Be polite', retryMetadata: { rule: 'tone' }, retryProcessorId: 'tone-check' },
    });
    const types = chunks!.map(c => c.type);
    expect(types).not.toContain('tripwire');
    expect(types.filter(type => type === 'finish')).toHaveLength(1);
    expect(await output.finishReason).toBe('stop');
  });

  it('a draft stopped mid-stream ends the run once the retries are used up (#31506)', async () => {
    const toneCheck: Processor = {
      id: 'tone-check',
      processOutputStream: async ({ part, abort }) => {
        if (part.type === 'text-delta') abort('Be polite', { retry: true });
        return part;
      },
    };

    const { output, chunks, requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      collectChunks: true,
      maxProcessorRetries: 1,
      outputProcessors: [toneCheck],
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: 'Whatever, it was the Visa.' });
      },
    });

    expect(requests).toHaveLength(2);
    expect(chunks!.filter(c => c.type === 'tripwire')).toHaveLength(1);
    expect(output.tripwire).toMatchObject({ reason: 'Be polite', processorId: 'tone-check' });
  });

  it('a stream processor sees how many rewrites were already asked for and can stop at its own limit (#31506)', async () => {
    const counts: number[] = [];
    const toneCheck: Processor = {
      id: 'tone-check',
      processOutputStream: async ({ part, abort, retryCount }) => {
        if (part.type === 'text-delta') {
          counts.push(retryCount);
          abort('Be polite', { retry: retryCount < 1 });
        }
        return part;
      },
    };

    const { output, requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      collectChunks: true,
      maxProcessorRetries: 3,
      outputProcessors: [toneCheck],
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: 'Whatever, it was the Visa.' });
      },
    });

    expect(requests).toHaveLength(2);
    expect([...new Set(counts)]).toEqual([0, 1]);
    expect(output.tripwire).toMatchObject({ reason: 'Be polite', processorId: 'tone-check' });
  });

  it('a processor that judges the whole reply so far does not see the rejected draft again (#31506)', async () => {
    const toneCheck: Processor = {
      id: 'tone-check',
      processOutputStream: async ({ part, streamParts, abort }) => {
        const reply = streamParts.map(p => (p.type === 'text-delta' ? p.payload.text : '')).join('');
        if (reply.includes('Whatever')) abort('Be polite', { retry: true });
        return part;
      },
    };

    const { output, chunks, requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      collectChunks: true,
      maxProcessorRetries: 1,
      outputProcessors: [toneCheck],
      fixtures: llm => {
        llm.on({ endpoint: 'chat', sequenceIndex: 0 }, { content: 'Whatever, it was the Visa.' });
        llm.on({ endpoint: 'chat', sequenceIndex: 1 }, { content: 'It was the Visa on file.' });
      },
    });

    expect(requests).toHaveLength(2);
    expect(chunks!.map(c => c.type)).not.toContain('tripwire');
    expect(await output.text).toBe('It was the Visa on file.');
  });

  it('a rejected draft leaves nothing held for the rewrite and closes its spans (#31506)', async () => {
    const { observability, ended } = captureOutcomeEvents();
    const toneCheck: Processor = {
      id: 'tone-check',
      processOutputStream: async ({ part, abort }) => {
        if (part.type === 'text-delta' && part.payload.text.includes('STOP')) abort('Be polite', { retry: true });
        return part;
      },
    };

    const { output, chunks, requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: CUSTOMER_QUESTION,
      collectChunks: true,
      maxProcessorRetries: 1,
      observability,
      // The batch still holds the draft's first words when the check rejects the rest.
      outputProcessors: [toneCheck, new BatchPartsProcessor({ batchSize: 100 })],
      fixtures: llm => {
        llm.on({ endpoint: 'chat', sequenceIndex: 0 }, { content: 'Whatever STOP' }, { chunkSize: 9 });
        llm.on({ endpoint: 'chat', sequenceIndex: 1 }, { content: 'It was the Visa on file.' });
      },
    });

    expect(requests).toHaveLength(2);
    expect(await output.text).toBe('It was the Visa on file.');
    const streamed = chunks!.flatMap(c => (c.type === 'text-delta' ? [c.payload.text] : [])).join('');
    expect(streamed).toBe('It was the Visa on file.');
    await vi.waitFor(() => expect(ended(SpanType.AGENT_RUN)).toHaveLength(1));
    expect(ended(SpanType.MODEL_STEP)).toHaveLength(2);
    expect(ended(SpanType.MODEL_INFERENCE)).toHaveLength(2);
    expect(ended(SpanType.AGENT_RUN)[0]!.outcome).toBe('success');
  });
});
