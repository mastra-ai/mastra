import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PrepareCommand } from '../prepare';
import { PersistableInMemoryMemory } from '../../storage';
import { rm, readFile } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createMockEmbedding } from '../../test-utils/mock-embeddings';

// Use fixture embeddings instead of the disk-cached OpenAI embedder
vi.mock('../../embeddings/cached-openai-provider', () => ({
  cachedOpenAI: { embedding: vi.fn(() => createMockEmbedding()) },
}));

// Working-memory and combined configs ingest through Gemini; answer locally instead.
vi.mock('@ai-sdk/google', async () => {
  const { createTextModel } = await import('../../test-utils/command-fixtures');
  return { google: () => createTextModel('Noted.') };
});

vi.mock('../../data/loader', async () => {
  const { testQuestions } = await import('../../test-utils/command-fixtures');
  class MockDatasetLoader {
    loadDataset = vi.fn().mockResolvedValue(testQuestions);
  }
  return { DatasetLoader: MockDatasetLoader };
});

// chalk is used for console colours only; return text unchanged for any style.
vi.mock('chalk', () => {
  const style: any = new Proxy((str: string) => str, { get: () => style });
  return { default: style };
});

vi.mock('ora', async () => {
  const { createSpinner } = await import('../../test-utils/command-fixtures');
  return { default: () => createSpinner() };
});

async function loadStore(questionDir: string) {
  const store = new PersistableInMemoryMemory({ readOnly: true });
  await store.hydrate(join(questionDir, 'db.json'));
  return store;
}

describe('PrepareCommand', () => {
  let command: PrepareCommand;
  let testDir: string;

  beforeEach(() => {
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    command = new PrepareCommand();
    testDir = join(tmpdir(), `prepare-test-${Date.now()}`);
    (command as any).baseDir = testDir;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (existsSync(testDir)) {
      await rm(testDir, { recursive: true });
    }
  });

  describe('run', () => {
    it('stores every haystack session and writes question metadata', async () => {
      await command.run({ dataset: 'longmemeval_s', memoryConfig: 'semantic-recall' });

      const q1Dir = join(testDir, 'longmemeval_s', 'semantic-recall', 'test-q1');
      const q2Dir = join(testDir, 'longmemeval_s', 'semantic-recall', 'test-q2');

      const meta1 = JSON.parse(await readFile(join(q1Dir, 'meta.json'), 'utf-8'));
      expect(meta1).toMatchObject({
        questionId: 'test-q1',
        questionType: 'single-session-user',
        question: 'What is my favorite color?',
        answer: 'Blue',
        resourceId: 'resource_test-q1',
        threadIds: ['session-1'],
        memoryConfig: 'semantic-recall',
      });

      const meta2 = JSON.parse(await readFile(join(q2Dir, 'meta.json'), 'utf-8'));
      expect(meta2).toMatchObject({
        questionId: 'test-q2',
        answer: 'You have a cat named Fluffy',
        threadIds: ['session-2', 'session-3'],
      });

      // The persisted file round-trips into memory storage with the original conversation.
      const store = await loadStore(q2Dir);
      const { messages } = await store.listMessages({ threadId: 'session-3' });
      expect(messages.map(m => JSON.stringify(m.content))).toEqual(
        expect.arrayContaining([expect.stringContaining('It is a cat named Fluffy')]),
      );
    });

    it('dates each stored session from the haystack dates', async () => {
      await command.run({ dataset: 'longmemeval_s', memoryConfig: 'semantic-recall', questionId: 'test-q2' });

      const store = await loadStore(join(testDir, 'longmemeval_s', 'semantic-recall', 'test-q2'));
      const session2 = await store.getThreadById({ threadId: 'session-2' });
      const session3 = await store.getThreadById({ threadId: 'session-3' });

      expect(session2?.createdAt.toISOString()).toBe(new Date('2024-01-01').toISOString());
      expect(session3?.createdAt.toISOString()).toBe(new Date('2024-01-02').toISOString());

      // Turns are 5 minutes apart, starting at the session's date.
      const messages2 = await store.listMessages({ threadId: 'session-2' });
      const messages3 = await store.listMessages({ threadId: 'session-3' });
      expect(messages2.messages.map(m => m.createdAt.toISOString())).toEqual([
        '2024-01-01T00:00:00.000Z',
        '2024-01-01T00:05:00.000Z',
      ]);
      expect(messages3.messages.map(m => m.createdAt.toISOString())).toEqual([
        '2024-01-02T00:00:00.000Z',
        '2024-01-02T00:05:00.000Z',
      ]);
    });

    it('dates observational-memory messages from the haystack dates', async () => {
      await command.run({ dataset: 'longmemeval_s', memoryConfig: 'observational-memory', questionId: 'test-q2' });

      const store = new PersistableInMemoryMemory({ readOnly: true });
      await store.hydrate(join(testDir, 'longmemeval_s', 'observational-memory', 'test-q2', 'om.json'));
      const session2 = await store.listMessages({ threadId: 'session-2' });
      const session3 = await store.listMessages({ threadId: 'session-3' });

      // Turns are 5 seconds apart, starting at the session's date.
      expect(session2.messages.map(m => m.createdAt.toISOString())).toEqual([
        '2024-01-01T00:00:00.000Z',
        '2024-01-01T00:00:05.000Z',
      ]);
      expect(session3.messages.map(m => m.createdAt.toISOString())).toEqual([
        '2024-01-02T00:00:00.000Z',
        '2024-01-02T00:00:05.000Z',
      ]);
    });

    it('writes vector embeddings for semantic-recall', async () => {
      await command.run({ dataset: 'longmemeval_s', memoryConfig: 'semantic-recall', subset: 1 });

      const q1Dir = join(testDir, 'longmemeval_s', 'semantic-recall', 'test-q1');
      const vectors = JSON.parse(await readFile(join(q1Dir, 'vector.json'), 'utf-8'));
      expect(Object.values(vectors).length).toBeGreaterThan(0);
    });

    it('only prepares the requested subset', async () => {
      await command.run({ dataset: 'longmemeval_s', memoryConfig: 'semantic-recall', subset: 1 });

      expect(existsSync(join(testDir, 'longmemeval_s', 'semantic-recall', 'test-q1', 'meta.json'))).toBe(true);
      expect(existsSync(join(testDir, 'longmemeval_s', 'semantic-recall', 'test-q2'))).toBe(false);
    });

    it('writes to a custom output directory for working-memory', async () => {
      const customDir = join(tmpdir(), `custom-prepare-${Date.now()}`);
      try {
        await command.run({
          dataset: 'longmemeval_s',
          memoryConfig: 'working-memory',
          outputDir: customDir,
          subset: 1,
        });

        expect(existsSync(join(customDir, 'longmemeval_s', 'working-memory', 'test-q1', 'meta.json'))).toBe(true);
      } finally {
        await rm(customDir, { recursive: true, force: true });
      }
    });

    it('stores messages and vectors for the combined config', async () => {
      await command.run({ dataset: 'longmemeval_s', memoryConfig: 'combined', subset: 1 });

      const q1Dir = join(testDir, 'longmemeval_s', 'combined', 'test-q1');
      expect(existsSync(join(q1Dir, 'meta.json'))).toBe(true);
      expect(existsSync(join(q1Dir, 'vector.json'))).toBe(true);
      const store = await loadStore(q1Dir);
      expect((await store.listMessages({ threadId: 'session-1' })).messages.length).toBeGreaterThan(0);
    });
  });
});
