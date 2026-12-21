import { describe, expect, it, vi } from 'vitest';

import { Agent } from '../agent';
import { MockMemory } from '../memory/mock';
import { RequestContext } from '../request-context';
import { InMemoryStore } from '../storage/mock';

import { Mastra } from './index';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

function memoryWithSettled(id: string, settled: () => Promise<void> = async () => {}) {
  const memory = new MockMemory();
  Object.defineProperty(memory, 'id', { value: id });
  const spy = vi.spyOn(memory, 'settled').mockImplementation(settled);
  return { memory, spy };
}

function agentWith(id: string, memory: ConstructorParameters<typeof Agent>[0]['memory']) {
  return new Agent({ id, name: id, instructions: 'test', model: 'openai/gpt-4o', memory });
}

describe('Mastra.shutdown() waits for memory background work (#32337)', () => {
  it('waits for an agent-only memory to settle before it closes storage', async () => {
    const gate = deferred();
    const events: string[] = [];
    const { memory } = memoryWithSettled('agent-only', async () => {
      await gate.promise;
      events.push('settled');
    });
    const storage = new InMemoryStore();
    vi.spyOn(storage, 'close').mockImplementation(async () => {
      events.push('storage closed');
    });
    const agent = agentWith('a', memory);
    const mastra = new Mastra({ storage, agents: { a: agent } });
    expect(mastra.listMemory()).toEqual({});
    await mastra.getAgent('a').getMemory();

    let done = false;
    const shutdown = mastra.shutdown({ drainTimeout: 5_000 }).then(() => {
      done = true;
    });
    await new Promise(r => setTimeout(r, 20));
    expect(done).toBe(false);

    gate.resolve();
    await shutdown;
    expect(events).toEqual(['settled', 'storage closed']);
  });

  it('settles a memory shared by agents and the registry once, and same-id objects separately', async () => {
    const shared = memoryWithSettled('shared');
    const twinA = memoryWithSettled('twin');
    const twinB = memoryWithSettled('twin');
    const mastra = new Mastra({
      memory: { shared: shared.memory },
      agents: {
        a: agentWith('a', shared.memory),
        b: agentWith('b', shared.memory),
        c: agentWith('c', twinA.memory),
        d: agentWith('d', twinB.memory),
      },
    });
    for (const id of ['a', 'b', 'c', 'd']) await mastra.getAgent(id).getMemory();

    await mastra.shutdown();

    expect(shared.spy).toHaveBeenCalledTimes(1);
    expect(twinA.spy).toHaveBeenCalledTimes(1);
    expect(twinB.spy).toHaveBeenCalledTimes(1);
  });

  it('settles the memory a dynamic factory resolved without calling the factory again', async () => {
    const resolved = memoryWithSettled('tenant');
    const factory = vi.fn(({ requestContext }: { requestContext: RequestContext }) => {
      expect(requestContext.get('tenant')).toBe('acme');
      return resolved.memory;
    });
    const unusedFactory = vi.fn(() => memoryWithSettled('never').memory);
    const mastra = new Mastra({
      agents: { a: agentWith('a', factory), b: agentWith('b', unusedFactory) },
    });
    const requestContext = new RequestContext([['tenant', 'acme']]);
    await mastra.getAgent('a').getMemory({ requestContext });
    expect(factory).toHaveBeenCalledTimes(1);

    await mastra.shutdown();

    expect(factory).toHaveBeenCalledTimes(1);
    expect(unusedFactory).not.toHaveBeenCalled();
    expect(resolved.spy).toHaveBeenCalledTimes(1);
  });

  it('settles a memory first used while another memory is still settling', async () => {
    const late = memoryWithSettled('late');
    let mastra!: Mastra;
    const early = memoryWithSettled('early', async () => {
      await mastra.getAgent('b').getMemory();
    });
    mastra = new Mastra({ agents: { a: agentWith('a', early.memory), b: agentWith('b', late.memory) } });
    await mastra.getAgent('a').getMemory();

    await mastra.shutdown();

    expect(early.spy).toHaveBeenCalledTimes(1);
    expect(late.spy).toHaveBeenCalledTimes(1);
  });

  it('logs a rejected or stuck settle and still finishes the rest of teardown within the deadline', async () => {
    const failure = new Error('settle failed');
    const rejected = memoryWithSettled('rejected', async () => {
      throw failure;
    });
    const stuck = memoryWithSettled('stuck', () => new Promise<void>(() => {}));
    const healthy = memoryWithSettled('healthy');
    const storage = new InMemoryStore();
    const close = vi.spyOn(storage, 'close');
    const mastra = new Mastra({
      storage,
      agents: {
        a: agentWith('a', rejected.memory),
        b: agentWith('b', stuck.memory),
        c: agentWith('c', healthy.memory),
      },
    });
    for (const id of ['a', 'b', 'c']) await mastra.getAgent(id).getMemory();
    const logger = mastra.getLogger();
    const error = vi.spyOn(logger, 'error');
    const warn = vi.spyOn(logger, 'warn');

    const started = Date.now();
    await mastra.shutdown({ drainTimeout: 100 });

    expect(Date.now() - started).toBeLessThan(2_000);
    expect(healthy.spy).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      'Memory background work failed during shutdown',
      expect.objectContaining({ memoryId: 'rejected', error: failure }),
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('memory'));
    expect(close).toHaveBeenCalledTimes(1);
  });
});
