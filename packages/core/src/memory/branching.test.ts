import { describe, expect, it } from 'vitest';
import type {
  BranchThreadInput,
  BranchThreadOutput,
  GetThreadBranchInput,
  ListThreadBranchesInput,
  ListThreadBranchesOutput,
  ThreadBranchHistoryOutput,
} from './branching';
import { assertNoReservedThreadBranchMetadata, MASTRA_THREAD_BRANCH_METADATA_KEY } from './branching';
import { inspectThreadBranchState } from './internal';
import { MockMemory } from './mock';

describe('MastraMemory thread branching contract', () => {
  it('keeps branching unsupported by default without affecting legacy methods', async () => {
    const memory = new MockMemory();

    expect(memory.supportsThreadBranching).toBe(false);
    await expect(memory.branchThread({ threadId: 'root', branchPointMessageId: 'message' })).rejects.toMatchObject({
      id: 'BRANCHING_UNSUPPORTED',
    });
    await expect(memory.getParentThread({ threadId: 'root' })).rejects.toMatchObject({
      id: 'BRANCHING_UNSUPPORTED',
    });
    await expect(memory.listBranches({ threadId: 'root' })).rejects.toMatchObject({
      id: 'BRANCHING_UNSUPPORTED',
    });
    await expect(memory.getBranchHistory({ threadId: 'root' })).rejects.toMatchObject({
      id: 'BRANCHING_UNSUPPORTED',
    });

    const thread = await memory.createThread({ resourceId: 'resource', threadId: 'legacy-thread' });
    expect(thread.id).toBe('legacy-thread');
  });

  it('fails closed when a branching implementation omits physical branch-state inspection', async () => {
    class IncompleteBranchingMemory extends MockMemory {
      override get supportsThreadBranching() {
        return true;
      }
    }

    await expect(inspectThreadBranchState(new IncompleteBranchingMemory(), 'thread')).rejects.toMatchObject({
      id: 'BRANCHING_UNSUPPORTED',
    });
  });

  it('exports the exact public branch type shapes', () => {
    const input = {
      threadId: 'root',
      branchPointMessageId: 'message',
      title: 'Branch',
      metadata: { purpose: 'test' },
    } satisfies BranchThreadInput;
    const getInput = { threadId: input.threadId } satisfies GetThreadBranchInput;
    const listInput = { ...getInput, page: 0, perPage: false } satisfies ListThreadBranchesInput;
    const output = null as BranchThreadOutput | null;
    const listOutput = null as ListThreadBranchesOutput | null;
    const historyOutput = null as ThreadBranchHistoryOutput | null;

    expect(input.branchPointMessageId).toBe('message');
    expect(listInput.perPage).toBe(false);
    expect(output).toBeNull();
    expect(listOutput).toBeNull();
    expect(historyOutput).toBeNull();
  });

  it.each([MASTRA_THREAD_BRANCH_METADATA_KEY, 'memoryTokenLimiter'])(
    'rejects caller-authored reserved metadata key %s before createThread writes',
    async reservedKey => {
      const memory = new MockMemory();

      await expect(
        memory.createThread({
          resourceId: 'resource',
          metadata: { [reservedKey]: {} },
        }),
      ).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });

      expect((await memory.listThreads({ perPage: false })).threads).toHaveLength(0);
    },
  );

  it('accepts a reserved key written back unchanged and rejects any change to it', () => {
    const createdAt = new Date('2026-12-01T00:00:00.000Z');
    const stored = {
      title: 'old',
      memoryTokenLimiter: { createdAt: createdAt.toISOString(), messageIds: ['m1'], maxTokens: 500 },
      [MASTRA_THREAD_BRANCH_METADATA_KEY]: { parentThreadId: 'root' },
    };

    // Read back as-is, with object keys reordered (as jsonb stores them), or with a Date for the ISO string.
    expect(() => assertNoReservedThreadBranchMetadata({ ...stored, title: 'new' }, stored)).not.toThrow();
    expect(() =>
      assertNoReservedThreadBranchMetadata(
        { memoryTokenLimiter: { maxTokens: 500, messageIds: ['m1'], createdAt } },
        stored,
      ),
    ).not.toThrow();

    for (const metadata of [
      { memoryTokenLimiter: { ...stored.memoryTokenLimiter, messageIds: ['m2'] } },
      { memoryTokenLimiter: { ...stored.memoryTokenLimiter, extra: true } },
      { [MASTRA_THREAD_BRANCH_METADATA_KEY]: { parentThreadId: 'other' } },
    ]) {
      expect(() => assertNoReservedThreadBranchMetadata(metadata, stored)).toThrow(/is reserved/);
    }
    // A key the stored thread does not have is never accepted.
    expect(() =>
      assertNoReservedThreadBranchMetadata({ memoryTokenLimiter: stored.memoryTokenLimiter }, { title: 'old' }),
    ).toThrow(/is reserved/);
    expect(() => assertNoReservedThreadBranchMetadata({ memoryTokenLimiter: stored.memoryTokenLimiter })).toThrow(
      /is reserved/,
    );
  });
});
