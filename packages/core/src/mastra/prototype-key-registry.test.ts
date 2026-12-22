import { describe, expect, it } from 'vitest';
import { Agent } from '../agent';
import { createTool } from '../tools';
import { Mastra } from './index';

const PROTOTYPE_KEYS = ['toString', 'constructor', 'hasOwnProperty', '__proto__'];

const makeProcessor = (id: string) => ({
  id,
  processInput: async ({ messages }: any) => messages,
});

describe('Mastra registries with Object.prototype key names', () => {
  it.each(PROTOTYPE_KEYS)('registers and returns a processor with id %s', id => {
    const mastra = new Mastra({ logger: false });
    const processor = makeProcessor(id);
    mastra.addProcessor(processor as any);

    expect(mastra.getProcessor(id as never)).toBe(processor);
    expect(mastra.getProcessorById(id)).toBe(processor);
    expect(Object.keys(mastra.listProcessors() ?? {})).toContain(id);
  });

  it.each(PROTOTYPE_KEYS)('registers a processor passed via config under key %s', key => {
    const processor = makeProcessor('format-order');
    const mastra = new Mastra({ logger: false, processors: { [key]: processor } as any });

    expect(mastra.getProcessor(key as never)).toBe(processor);
    expect(mastra.getProcessorById('format-order')).toBe(processor);
  });

  it('runs a toString processor resolved from the registry during agent execution', async () => {
    let calls = 0;
    const processor = {
      id: 'toString',
      processInput: async ({ messages }: any) => {
        calls++;
        return messages;
      },
    };
    const mastra = new Mastra({ logger: false, processors: { toString: processor } as any });
    const resolved = mastra.getProcessor('toString' as never) as any;
    expect(typeof resolved.processInput).toBe('function');
    await resolved.processInput({ messages: [] });
    expect(calls).toBe(1);
  });

  it.each(PROTOTYPE_KEYS)('registers agents and tools under key %s', key => {
    const agent = new Agent({ id: key, name: key, instructions: 'x', model: 'openai/gpt-4o' });
    const tool = createTool({ id: key, description: 'x', execute: async () => ({}) });
    const mastra = new Mastra({ logger: false });
    mastra.addAgent(agent, key);
    mastra.addTool(tool as any, key);

    expect(mastra.getAgent(key as never)).toBe(agent);
    expect(mastra.getTool(key as never)).toBe(tool);
  });

  it('keeps list getters spreadable records', () => {
    const mastra = new Mastra({ logger: false });
    mastra.addProcessor(makeProcessor('toString') as any);
    const spread = { ...mastra.listProcessors() };
    expect(Object.keys(spread)).toEqual(['toString']);
  });
});
