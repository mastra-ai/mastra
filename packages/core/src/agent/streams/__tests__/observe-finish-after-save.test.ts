/**
 * A reader following a run with `agent.observe(runId)` sees it end only after the run's
 * answer is saved to memory, the same guarantee the caller's own stream gives (#33731).
 */
import { createOpenAI } from '@ai-sdk/openai-v5';
import { describe, expect, it, vi } from 'vitest';
import { useLoopScenarioAimock } from '../../../loop/test-utils/aimock/aimock-scenario';
import { SCENARIO_MODEL_ID } from '../../../loop/test-utils/aimock/types';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { Agent } from '../../agent';

/** Runs `beforeSave` before each store write that carries the assistant's answer. */
const interceptAnswerSave = async (memory: MockMemory, beforeSave: () => Promise<void>) => {
  const store = (await memory.storage.getStore('memory'))!;
  const saveMessages = store.saveMessages.bind(store);
  store.saveMessages = (async (args: any) => {
    if (args.messages.some((m: any) => m.role === 'assistant')) await beforeSave();
    return saveMessages(args);
  }) as typeof store.saveMessages;
};

describe('agent.observe(runId) and memory persistence', () => {
  const getMock = useLoopScenarioAimock();

  it.each([0, 200])('ends after the answer is saved to memory (save delay %ims)', async delayMs => {
    getMock().on({ endpoint: 'chat' }, { content: 'Hello there.' });
    const openai = createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${getMock().url}/v1` });
    const memory = new MockMemory();
    await interceptAnswerSave(memory, () => new Promise(resolve => setTimeout(resolve, delayMs)));

    const agent = new Agent({
      id: 'observe-agent',
      name: 'observe-agent',
      instructions: 'Be brief.',
      model: openai(SCENARIO_MODEL_ID),
      memory,
    });
    new Mastra({ agents: { agent }, logger: false });

    const threadId = 'thread-1';
    const resourceId = 'user-1';
    const answerSaved = async () => {
      const { messages } = await memory.recall({ threadId, resourceId });
      return messages.some(m => m.role === 'assistant');
    };

    const output = await agent.stream('Say hello.', { memory: { thread: threadId, resource: resourceId } });
    const observed = await agent.observe(output.runId);

    const readObserved = (async () => {
      let text = '';
      for await (const chunk of observed.fullStream) {
        if (chunk.type === 'text-delta') text += chunk.payload.text;
      }
      return { text, saved: await answerSaved() };
    })();
    const readOriginal = (async () => {
      let text = '';
      for await (const chunk of output.fullStream) {
        if (chunk.type === 'text-delta') text += chunk.payload.text;
      }
      return { text, saved: await answerSaved() };
    })();

    expect(await readOriginal).toEqual({ text: 'Hello there.', saved: true });
    expect(await readObserved).toEqual({ text: 'Hello there.', saved: true });
  });

  it('ends when the caller never reads its own stream', async () => {
    getMock().on({ endpoint: 'chat' }, { content: 'Hello there.' });
    const openai = createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${getMock().url}/v1` });
    const memory = new MockMemory();
    const agent = new Agent({
      id: 'observe-agent',
      name: 'observe-agent',
      instructions: 'Be brief.',
      model: openai(SCENARIO_MODEL_ID),
      memory,
    });
    new Mastra({ agents: { agent }, logger: false });

    const output = await agent.stream('Say hello.', { memory: { thread: 'thread-2', resource: 'user-1' } });
    const observed = await agent.observe(output.runId);
    const types: string[] = [];
    for await (const chunk of observed.fullStream) types.push(chunk.type);
    expect(types.at(-1)).toBe('finish');
  });

  it('ends with an error when the caller onFinish throws', async () => {
    getMock().on({ endpoint: 'chat' }, { content: 'Hello there.' });
    const openai = createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${getMock().url}/v1` });
    const agent = new Agent({
      id: 'observe-agent',
      name: 'observe-agent',
      instructions: 'Be brief.',
      model: openai(SCENARIO_MODEL_ID),
    });
    new Mastra({ agents: { agent }, logger: false });

    const output = await agent.stream('Say hello.', {
      onFinish: () => {
        throw new Error('onFinish failed');
      },
    });
    const observed = await agent.observe(output.runId);
    const readObserved = (async () => {
      const types: string[] = [];
      try {
        for await (const chunk of observed.fullStream) types.push(chunk.type);
      } catch {
        types.push('thrown');
      }
      return types;
    })();
    await output.consumeStream().catch(() => {});
    const timeout = new Promise<'hung'>(resolve => setTimeout(() => resolve('hung'), 3_000).unref());
    const types = await Promise.race([readObserved, timeout]);
    expect(types).not.toBe('hung');
    expect((types as string[]).at(-1)).not.toBe('finish');
    expect(types as string[]).toEqual(expect.arrayContaining([expect.stringMatching(/^(error|thrown)$/)]));
  });

  it('ends observers and releases the run when it is aborted during the final memory save', async () => {
    getMock().on({ endpoint: 'chat' }, { content: 'Hello there.' });
    const openai = createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${getMock().url}/v1` });
    const memory = new MockMemory();
    let saving!: () => void;
    const savingStarted = new Promise<void>(resolve => (saving = resolve));
    let releaseSave!: () => void;
    const saveGate = new Promise<void>(resolve => (releaseSave = resolve));
    await interceptAnswerSave(memory, async () => {
      saving();
      await saveGate;
    });
    const agent = new Agent({
      id: 'observe-agent',
      name: 'observe-agent',
      instructions: 'Be brief.',
      model: openai(SCENARIO_MODEL_ID),
      memory,
    });
    new Mastra({ agents: { agent }, logger: false });
    const output = await agent.stream('Say hello.', { memory: { thread: 'thread-3', resource: 'user-1' } });
    const observed = await agent.observe(output.runId);
    const reading = (async () => {
      try {
        for await (const _chunk of observed.fullStream);
      } catch {}
      return 'ended' as const;
    })();
    const consuming = output.consumeStream().catch(() => {});
    await savingStarted;
    agent.abortRunStream(output.runId);
    releaseSave();
    await consuming;

    const timeout = new Promise<'hung'>(resolve => setTimeout(() => resolve('hung'), 3_000).unref());
    expect(await Promise.race([reading, timeout])).toBe('ended');
    await vi.waitFor(() => expect(agent.__getPublishedRunOwner(output.runId)).toBeUndefined());
  });

  it('ends observers with finish, after the save, when the caller disconnects from its own stream', async () => {
    getMock().on({ endpoint: 'chat' }, { content: 'Hello there.' });
    const openai = createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${getMock().url}/v1` });
    const memory = new MockMemory();
    await interceptAnswerSave(memory, () => new Promise(resolve => setTimeout(resolve, 100)));
    const agent = new Agent({
      id: 'observe-agent',
      name: 'observe-agent',
      instructions: 'Be brief.',
      model: openai(SCENARIO_MODEL_ID),
      memory,
    });
    new Mastra({ agents: { agent }, logger: false });
    const threadId = 'thread-4';
    const resourceId = 'user-1';

    const output = await agent.stream('Say hello.', { memory: { thread: threadId, resource: resourceId } });
    const observed = await agent.observe(output.runId);
    // An HTTP client that goes away cancels the response body, i.e. the caller's reader.
    const reader = output.fullStream.getReader();
    await reader.read();
    await reader.cancel(new Error('client disconnected'));

    const types: string[] = [];
    for await (const chunk of observed.fullStream) types.push(chunk.type);
    const { messages } = await memory.recall({ threadId, resourceId });
    expect(types.at(-1)).toBe('finish');
    expect(messages.some(m => m.role === 'assistant')).toBe(true);
  });
});
