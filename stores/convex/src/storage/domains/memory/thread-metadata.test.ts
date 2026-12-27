import { MastraError } from '@mastra/core/error';
import type { StorageThreadType } from '@mastra/core/memory';
import { describe, expect, it, vi } from 'vitest';
import { handleTypedOperation } from '../../../server/storage';
import type { ConvexAdminClient } from '../../client';
import type { StorageRequest, RunClaimRequest } from '../../types';
import { MemoryConvex } from './index';

const id = 'thread';
const fence = { runId: 'run', ownerId: 'owner', generation: 1 };
const row = {
  _id: 'doc',
  id,
  resourceId: 'resource',
  metadata: '{"mastra":{"original":true}}',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};
const update = (thread: StorageThreadType) => ({ mastra: Object.assign({}, thread.metadata?.mastra, { b: true }) });
function domain(callStorage: (request: StorageRequest | RunClaimRequest) => Promise<unknown>) {
  const client = {
    callStorage,
    callStorageRaw: async (request: RunClaimRequest) => ({ result: await callStorage(request) }),
  } as unknown as ConvexAdminClient;
  return new MemoryConvex({ client });
}
describe('Convex thread metadata', () => {
  it('recomputes a nested patch when two stores read the same thread before either writes', async () => {
    const stored = structuredClone(row);
    const ctx = {
      db: {
        query: () => ({ withIndex: () => ({ unique: async () => stored }) }),
        patch: async (_id: string, data: object) => Object.assign(stored, data),
      },
    } as unknown as Parameters<typeof handleTypedOperation>[0];
    // The fake database serializes mutations, not the client reads before them.
    let queue = Promise.resolve();
    const call = async (request: StorageRequest | RunClaimRequest) => {
      if (request.op === 'load') return structuredClone(stored);
      if (request.op !== 'compareAndSetThreadMetadata' && request.op !== 'updateThread') throw new Error(request.op);
      const write = queue.then(() => handleTypedOperation(ctx, 'mastra_threads', request));
      queue = write.then(() => {});
      const response = await write;
      if (!response.ok) throw new Error(response.error);
      return response.result;
    };
    const second = vi.fn(update);
    await Promise.all([
      domain(call).updateThreadMetadata({ id, update: () => ({ mastra: { original: true, a: true } }) }),
      domain(call).updateThreadMetadata({ id, update: second }),
    ]);
    expect(stored.metadata).toEqual({ mastra: { original: true, a: true, b: true } });
    expect(second).toHaveBeenCalledTimes(2);
  });
  it('stops after 100 conflicts without writing unconditionally', async () => {
    vi.useFakeTimers();
    try {
      const mock = vi.fn(update);
      const memory = domain(async req => {
        if (req.op === 'load') return row;
        expect(req.op).toBe('compareAndSetThreadMetadata');
        return { status: 'changed' };
      });
      const result = expect(memory.updateThreadMetadata({ id, update: mock })).rejects.toThrow('100 attempts');
      await Promise.all([result, vi.runAllTimersAsync()]);
      await result;
      expect(mock).toHaveBeenCalledTimes(100);
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([true, false])('warns once and uses the legacy operation with the same fence (fenced: %s)', async fenced => {
    const writes: string[] = [];
    const memory = domain(async req => {
      if (req.op === 'load') return row;
      expect(req.op === 'fenced').toBe(fenced);
      const op = req.op === 'fenced' ? req.request?.op : req.op;
      writes.push(String(op));
      if (op !== 'updateThread') throw new Error(`Unsupported operation ${op}`);
      return row;
    });
    const warn = vi.spyOn(memory['logger'], 'warn').mockImplementation(() => {});
    try {
      for (let i = 0; i < 2; i++) await memory.updateThreadMetadata({ id, update, fence: fenced ? fence : undefined });
      expect(writes).toEqual(['compareAndSetThreadMetadata', 'updateThread', 'updateThread']);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
  it.each([
    'network error',
    'timeout',
    'Unsupported operation compareAndSetThreadMetadata for table other',
    'Unsupported operation fenced',
  ])('does not retry or downgrade on %s', async message => {
    const writes: string[] = [];
    const memory = domain(async req => {
      if (req.op === 'load') return row;
      writes.push(req.op === 'fenced' ? String(req.request?.op) : req.op);
      throw new Error(message);
    });
    const result = memory.updateThreadMetadata({ id, update, fence });
    await expect(result).rejects.toBeInstanceOf(MastraError);
    await expect(result).rejects.toThrow(
      message === 'Unsupported operation fenced' ? 'does not support run fencing' : message,
    );
    expect(writes).toEqual(['compareAndSetThreadMetadata']);
  });
  it('returns null when the thread disappears between read and write', async () => {
    const memory = domain(async req => (req.op === 'load' ? row : { status: 'missing' }));
    expect(await memory.updateThreadMetadata({ id, update })).toBeNull();
  });
});
