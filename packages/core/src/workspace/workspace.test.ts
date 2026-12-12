import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { RequestContext } from '../request-context';
import { WORKSPACE_TOOLS } from './constants';
import {
  WorkspaceError,
  FilesystemNotAvailableError,
  SandboxNotAvailableError,
  SearchNotAvailableError,
  WorkspaceNotReadyError,
} from './errors';
import { CompositeFilesystem, LocalFilesystem } from './filesystem';
import { LSPManager } from './lsp';
import { LocalSandbox } from './sandbox';
import { SearchEngine } from './search/search-engine';
import { ResolvedSourceWorkspaceSkills } from './skills/workspace-skills';
import { createWorkspaceTools } from './tools';
import { Workspace } from './workspace';

// =============================================================================
// Helpers
// =============================================================================

/** Create a SKILL.md file with valid frontmatter */
function skillContent(name: string, description: string): string {
  return `---
name: ${name}
description: ${description}
---

Instructions for the ${name} skill. This skill helps with ${description}.
`;
}

/** Create skill directories with SKILL.md files inside a base directory */
async function createSkillFixtures(baseDir: string): Promise<void> {
  await fs.mkdir(path.join(baseDir, 'skills', 'travel-tips'), { recursive: true });
  await fs.writeFile(
    path.join(baseDir, 'skills', 'travel-tips', 'SKILL.md'),
    skillContent('travel-tips', 'providing travel tips and recommendations'),
  );

  await fs.mkdir(path.join(baseDir, 'skills', 'language-helper'), { recursive: true });
  await fs.writeFile(
    path.join(baseDir, 'skills', 'language-helper', 'SKILL.md'),
    skillContent('language-helper', 'translating common phrases for travelers'),
  );
  await fs.mkdir(path.join(baseDir, 'skills', 'language-helper', 'references'), { recursive: true });
  await fs.writeFile(
    path.join(baseDir, 'skills', 'language-helper', 'references', 'phrases.md'),
    'Common Japanese phrases: konnichiwa, arigatou, sumimasen',
  );
}

/** Create travel guide content files inside a base directory */
async function createDocsFixtures(baseDir: string): Promise<void> {
  await fs.mkdir(path.join(baseDir, 'docs', 'london'), { recursive: true });
  await fs.mkdir(path.join(baseDir, 'docs', 'tokyo'), { recursive: true });
  await fs.writeFile(
    path.join(baseDir, 'docs', 'london', 'activities.md'),
    'London has many activities including visiting the Tower of London and Big Ben',
  );
  await fs.writeFile(
    path.join(baseDir, 'docs', 'tokyo', 'activities.md'),
    'Tokyo offers amazing experiences like visiting Shibuya crossing and Senso-ji temple',
  );
  await fs.writeFile(path.join(baseDir, 'docs', 'overview.txt'), 'A travel guide covering major cities worldwide');
}

// =============================================================================
// Tests
// =============================================================================

describe('Workspace', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-test-'));
  });

  afterEach(async () => {
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  // ===========================================================================
  // serializeForSpan
  // ===========================================================================
  describe('serializeForSpan', () => {
    it('should expose only id, name, and status', () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({ id: 'ws-1', name: 'My Workspace', filesystem, sandbox });

      expect(workspace.serializeForSpan()).toEqual({ id: 'ws-1', name: 'My Workspace', status: 'pending' });
    });
  });

  // ===========================================================================
  // Constructor
  // ===========================================================================
  describe('constructor', () => {
    it('should create workspace with filesystem only', () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({ filesystem });

      expect(workspace.id).toBeDefined();
      expect(workspace.name).toContain('workspace-');
      expect(workspace.status).toBe('pending');
      expect(workspace.filesystem).toBe(filesystem);
      expect(workspace.sandbox).toBeUndefined();
    });

    it('should create workspace with sandbox only', () => {
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({ sandbox });

      expect(workspace.sandbox).toBe(sandbox);
      expect(workspace.filesystem).toBeUndefined();
    });

    it('should create workspace with both filesystem and sandbox', () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({ filesystem, sandbox });

      expect(workspace.filesystem).toBe(filesystem);
      expect(workspace.sandbox).toBe(sandbox);
    });

    it('should accept custom id and name', () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        id: 'custom-id',
        name: 'Custom Workspace',
        filesystem,
      });

      expect(workspace.id).toBe('custom-id');
      expect(workspace.name).toBe('Custom Workspace');
    });

    it('should throw when neither filesystem nor sandbox nor skills provided', () => {
      expect(() => new Workspace({})).toThrow('Workspace requires at least a filesystem, sandbox, or skills');
    });
  });

  // ===========================================================================
  // File Operations (via filesystem property)
  // ===========================================================================
  describe('file operations', () => {
    it('should read file from filesystem', async () => {
      // Create a test file
      await fs.writeFile(path.join(tempDir, 'test.txt'), 'Hello World');

      const filesystem = new LocalFilesystem({
        basePath: tempDir,
      });
      const workspace = new Workspace({ filesystem });

      const content = await workspace.filesystem.readFile('test.txt');
      expect(content.toString()).toBe('Hello World');
    });

    it('should write file to filesystem', async () => {
      const filesystem = new LocalFilesystem({
        basePath: tempDir,
      });
      const workspace = new Workspace({ filesystem });

      await workspace.filesystem.writeFile('test.txt', 'Hello World');

      const content = await fs.readFile(path.join(tempDir, 'test.txt'), 'utf-8');
      expect(content).toBe('Hello World');
    });

    it('should list directory contents', async () => {
      // Create test files
      await fs.mkdir(path.join(tempDir, 'dir'), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'dir', 'file.txt'), 'content');

      const filesystem = new LocalFilesystem({
        basePath: tempDir,
      });
      const workspace = new Workspace({ filesystem });

      const entries = await workspace.filesystem.readdir('dir');
      expect(entries).toHaveLength(1);
      expect(entries[0]?.name).toBe('file.txt');
    });

    it('should check if path exists', async () => {
      await fs.writeFile(path.join(tempDir, 'exists.txt'), 'content');

      const filesystem = new LocalFilesystem({
        basePath: tempDir,
      });
      const workspace = new Workspace({ filesystem });

      expect(await workspace.filesystem.exists('exists.txt')).toBe(true);
      expect(await workspace.filesystem.exists('notexists.txt')).toBe(false);
    });

    it('should expose filesystem as undefined when not configured', async () => {
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const sandboxOnly = new Workspace({ sandbox });

      expect(sandboxOnly.filesystem).toBeUndefined();
    });
  });

  // ===========================================================================
  // Sandbox Operations (via sandbox property)
  // ===========================================================================
  describe('sandbox operations', () => {
    it('should execute command in sandbox', async () => {
      const sandbox = new LocalSandbox({ workingDirectory: tempDir, env: process.env });
      const workspace = new Workspace({ sandbox });

      await workspace.init();
      const result = await workspace.sandbox.executeCommand('echo', ['hello']);

      expect(result.success).toBe(true);
      expect(result.stdout.trim()).toBe('hello');

      await workspace.destroy();
    });

    it('should expose sandbox as undefined when not configured', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const fsOnly = new Workspace({ filesystem });

      expect(fsOnly.sandbox).toBeUndefined();
    });
  });

  // ===========================================================================
  // Search Operations
  // ===========================================================================
  describe('search operations', () => {
    it('should have canBM25=true when bm25 is enabled', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
      });

      expect(workspace.canBM25).toBe(true);
      expect(workspace.canVector).toBe(false);
      expect(workspace.canHybrid).toBe(false);
    });

    it('should have canBM25=false when bm25 not configured', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({ filesystem });

      expect(workspace.canBM25).toBe(false);
    });

    it('should index and search content', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
      });

      await workspace.index('/doc1.txt', 'The quick brown fox jumps over the lazy dog');
      await workspace.index('/doc2.txt', 'A lazy cat sleeps all day');

      const results = await workspace.search('lazy');

      expect(results.length).toBeGreaterThan(0);
      expect(results.some(r => r.id === '/doc1.txt')).toBe(true);
    });

    it('should throw SearchNotAvailableError when search not configured', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({ filesystem });

      await expect(workspace.index('/test', 'content')).rejects.toThrow(SearchNotAvailableError);
      await expect(workspace.search('query')).rejects.toThrow(SearchNotAvailableError);
    });

    it('should support search with topK and minScore options', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
      });

      await workspace.index('/doc1.txt', 'machine learning is great');
      await workspace.index('/doc2.txt', 'machine learning algorithms');
      await workspace.index('/doc3.txt', 'deep learning neural networks');

      const resultsTopK = await workspace.search('learning', { topK: 2 });
      expect(resultsTopK.length).toBe(2);

      const resultsAll = await workspace.search('learning');
      expect(resultsAll.length).toBe(3);
    });

    it('should return lineRange in search results', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
      });

      const content = `Line 1 introduction
Line 2 has machine learning
Line 3 conclusion`;

      await workspace.index('/doc.txt', content);

      const results = await workspace.search('machine');
      expect(results[0]?.lineRange).toEqual({ start: 2, end: 2 });
    });

    it('should support metadata in indexed documents', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
      });

      await workspace.index('/doc.txt', 'Test content', { metadata: { category: 'test', priority: 1 } });

      const results = await workspace.search('test');
      expect(results[0]?.metadata?.category).toBe('test');
      expect(results[0]?.metadata?.priority).toBe(1);
    });

    it('should generate SQL-compatible index names for vector stores', async () => {
      // SQL identifier pattern used by PgVector, LibSQL, etc.
      const SQL_IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

      // Track what index name is passed to the vector store
      let capturedIndexName: string | undefined;

      // Mock vector store that validates index names like PgVector does
      const mockVectorStore = {
        id: 'mock-vector',
        upsert: vi.fn(async ({ indexName }: { indexName: string }) => {
          capturedIndexName = indexName;
          // Validate like PgVector does
          if (!indexName.match(SQL_IDENTIFIER_PATTERN)) {
            throw new Error(
              `Invalid index name: ${indexName}. Must start with a letter or underscore, contain only letters, numbers, or underscores.`,
            );
          }
          return [];
        }),
        query: vi.fn(async () => []),
        deleteVector: vi.fn(async () => {}),
      };

      const mockEmbedder = vi.fn(async () => [0.1, 0.2, 0.3]);

      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        id: 'test_workspace', // Underscore-only ID
        filesystem,
        vectorStore: mockVectorStore as any,
        embedder: mockEmbedder,
      });

      // This should work - the generated index name should be SQL-compatible
      await workspace.index('/doc.txt', 'Test content for vector search');

      // Verify the index name passed to vector store is SQL-compatible
      expect(capturedIndexName).toBeDefined();
      expect(capturedIndexName).toMatch(SQL_IDENTIFIER_PATTERN);
      // Should not contain hyphens
      expect(capturedIndexName).not.toContain('-');
    });

    it('should sanitize hyphenated workspace IDs in index names', async () => {
      const SQL_IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
      let capturedIndexName: string | undefined;

      const mockVectorStore = {
        id: 'mock-vector',
        upsert: vi.fn(async ({ indexName }: { indexName: string }) => {
          capturedIndexName = indexName;
          if (!indexName.match(SQL_IDENTIFIER_PATTERN)) {
            throw new Error(`Invalid index name: ${indexName}`);
          }
          return [];
        }),
        query: vi.fn(async () => []),
        deleteVector: vi.fn(async () => {}),
      };

      const mockEmbedder = vi.fn(async () => [0.1, 0.2, 0.3]);

      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        id: 'my-workspace-id', // Hyphenated ID (like auto-generated IDs)
        filesystem,
        vectorStore: mockVectorStore as any,
        embedder: mockEmbedder,
      });

      await workspace.index('/doc.txt', 'Test content');

      // Hyphens should be replaced with underscores
      expect(capturedIndexName).toBe('my_workspace_id_search');
      expect(capturedIndexName).toMatch(SQL_IDENTIFIER_PATTERN);
    });

    it('should allow custom searchIndexName configuration', async () => {
      let capturedIndexName: string | undefined;

      const mockVectorStore = {
        id: 'mock-vector',
        upsert: vi.fn(async ({ indexName }: { indexName: string }) => {
          capturedIndexName = indexName;
          return [];
        }),
        query: vi.fn(async () => []),
        deleteVector: vi.fn(async () => {}),
      };

      const mockEmbedder = vi.fn(async () => [0.1, 0.2, 0.3]);

      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        id: 'my-workspace',
        filesystem,
        vectorStore: mockVectorStore as any,
        embedder: mockEmbedder,
        searchIndexName: 'custom_index_name', // Custom index name
      });

      await workspace.index('/doc.txt', 'Test content');

      // Should use the custom index name
      expect(capturedIndexName).toBe('custom_index_name');
    });

    it('should throw error for invalid searchIndexName starting with digit', async () => {
      const mockVectorStore = {
        id: 'mock-vector',
        upsert: vi.fn(async () => []),
        query: vi.fn(async () => []),
        deleteVector: vi.fn(async () => {}),
      };

      const mockEmbedder = vi.fn(async () => [0.1, 0.2, 0.3]);
      const filesystem = new LocalFilesystem({ basePath: tempDir });

      expect(
        () =>
          new Workspace({
            filesystem,
            vectorStore: mockVectorStore as any,
            embedder: mockEmbedder,
            searchIndexName: '123_invalid', // Invalid: starts with digit
          }),
      ).toThrow(/Invalid searchIndexName/);
    });

    it('should throw error for searchIndexName exceeding 63 characters', async () => {
      const mockVectorStore = {
        id: 'mock-vector',
        upsert: vi.fn(async () => []),
        query: vi.fn(async () => []),
        deleteVector: vi.fn(async () => {}),
      };

      const mockEmbedder = vi.fn(async () => [0.1, 0.2, 0.3]);
      const filesystem = new LocalFilesystem({ basePath: tempDir });

      const longName = 'a'.repeat(64); // 64 characters, exceeds limit

      expect(
        () =>
          new Workspace({
            filesystem,
            vectorStore: mockVectorStore as any,
            embedder: mockEmbedder,
            searchIndexName: longName,
          }),
      ).toThrow(/exceeds 63 characters/);
    });

    it('should sanitize special characters in workspace ID for index name', async () => {
      const SQL_IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
      let capturedIndexName: string | undefined;

      const mockVectorStore = {
        id: 'mock-vector',
        upsert: vi.fn(async ({ indexName }: { indexName: string }) => {
          capturedIndexName = indexName;
          return [];
        }),
        query: vi.fn(async () => []),
        deleteVector: vi.fn(async () => {}),
      };

      const mockEmbedder = vi.fn(async () => [0.1, 0.2, 0.3]);

      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        id: 'my.workspace@123', // Special characters that need sanitizing
        filesystem,
        vectorStore: mockVectorStore as any,
        embedder: mockEmbedder,
      });

      await workspace.index('/doc.txt', 'Test content');

      // All special chars should be replaced with underscores
      expect(capturedIndexName).toBe('my_workspace_123_search');
      expect(capturedIndexName).toMatch(SQL_IDENTIFIER_PATTERN);
    });

    describe('with a vector store that embeds server-side', () => {
      const makeStore = () => ({
        id: 'mock-vector',
        isSelfEmbedding: true,
        createIndex: vi.fn(async () => {}),
        upsert: vi.fn(async () => []),
        query: vi.fn(async () => []),
        deleteVector: vi.fn(async () => {}),
      });

      it('should offer vector search without an embedder', () => {
        const workspace = new Workspace({
          filesystem: new LocalFilesystem({ basePath: tempDir }),
          vectorStore: makeStore() as any,
        });

        expect(workspace.canVector).toBe(true);
      });

      it('should still require an embedder for a store that does not embed server-side', () => {
        const store = { ...makeStore(), isSelfEmbedding: false };

        expect(
          () => new Workspace({ filesystem: new LocalFilesystem({ basePath: tempDir }), vectorStore: store as any }),
        ).toThrow(/vectorStore requires an embedder/);
      });

      it('should index and search through the store as text', async () => {
        const store = makeStore();
        const workspace = new Workspace({
          id: 'my-workspace-id',
          filesystem: new LocalFilesystem({ basePath: tempDir }),
          vectorStore: store as any,
        });

        await workspace.index('/doc.txt', 'Reset passwords from the account settings page.');
        await workspace.search('password reset', { mode: 'vector' });

        expect(store.createIndex).toHaveBeenCalledWith({ indexName: 'my_workspace_id_search_selfembed' });
        expect(store.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            indexName: 'my_workspace_id_search_selfembed',
            documents: ['Reset passwords from the account settings page.'],
          }),
        );
        expect(store.query).toHaveBeenCalledWith(
          expect.objectContaining({ indexName: 'my_workspace_id_search_selfembed', queryText: 'password reset' }),
        );
      });

      it('should keep a custom searchIndexName as given', async () => {
        const store = makeStore();
        const workspace = new Workspace({
          filesystem: new LocalFilesystem({ basePath: tempDir }),
          vectorStore: store as any,
          searchIndexName: 'custom_index_name',
        });

        await workspace.index('/doc.txt', 'Test content');

        expect(store.createIndex).toHaveBeenCalledWith({ indexName: 'custom_index_name' });
      });

      it('should keep the default index name when an embedder is configured', async () => {
        const store = makeStore();
        const workspace = new Workspace({
          id: 'my-workspace-id',
          filesystem: new LocalFilesystem({ basePath: tempDir }),
          vectorStore: store as any,
          embedder: vi.fn(async () => [0.1, 0.2, 0.3]),
        });

        await workspace.index('/doc.txt', 'Test content');

        expect(store.createIndex).toHaveBeenCalledWith({ indexName: 'my_workspace_id_search', dimension: 3 });
      });
    });

    it('should release the search index on destroy', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
      });

      await workspace.index('/doc1.txt', 'The quick brown fox jumps over the lazy dog');
      expect((await workspace.search('lazy')).length).toBeGreaterThan(0);

      await workspace.destroy();

      // The indexed document text must not survive destroy(): otherwise the
      // whole index stays reachable for the lifetime of the process.
      expect(await workspace.search('lazy')).toEqual([]);
    });

    it('stop() stops the sandbox but keeps the workspace usable', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({ filesystem, sandbox, bm25: true });

      await workspace.index('/doc1.txt', 'The quick brown fox jumps over the lazy dog');
      await sandbox._start();
      expect(sandbox.status).toBe('running');

      await workspace.stop();

      expect(sandbox.status).toBe('stopped');
      // Not a teardown: the search index survives and the workspace stays usable.
      expect((await workspace.search('quick')).length).toBeGreaterThan(0);
    });

    it('coalesces concurrent stop() calls onto one in-flight teardown', async () => {
      let stops = 0;
      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const sandbox = {
        provider: 'fake',
        stop: async () => {
          stops += 1;
          await gate;
        },
      } as any;
      const workspace = new Workspace({
        filesystem: new LocalFilesystem({ basePath: tempDir }),
        sandbox,
      });

      const first = workspace.stop();
      const second = workspace.stop();
      release();
      await Promise.all([first, second]);

      expect(stops).toBe(1);
    });

    it('destroy() waits for an in-flight stop() and wins', async () => {
      let stopStarted!: () => void;
      const stopStartedGate = new Promise<void>(resolve => {
        stopStarted = resolve;
      });
      let releaseStop!: () => void;
      const stopGate = new Promise<void>(resolve => {
        releaseStop = resolve;
      });
      const order: string[] = [];
      const sandbox = {
        provider: 'fake',
        stop: async () => {
          order.push('stop:start');
          stopStarted();
          await stopGate;
          order.push('stop:end');
        },
        destroy: async () => {
          order.push('destroy');
        },
      } as any;
      const workspace = new Workspace({
        filesystem: new LocalFilesystem({ basePath: tempDir }),
        sandbox,
      });

      const stopping = workspace.stop();
      await stopStartedGate;
      const destroying = workspace.destroy();
      releaseStop();
      await Promise.all([stopping, destroying]);

      // The destroy must not interleave with the stop's teardown.
      expect(order).toEqual(['stop:start', 'stop:end', 'destroy']);
      expect(workspace.status).toBe('destroyed');
    });

    it('concurrent destroy() calls during an in-flight stop() destroy once', async () => {
      let stopStarted!: () => void;
      const stopStartedGate = new Promise<void>(resolve => {
        stopStarted = resolve;
      });
      let releaseStop!: () => void;
      const stopGate = new Promise<void>(resolve => {
        releaseStop = resolve;
      });
      let destroys = 0;
      const sandbox = {
        provider: 'fake',
        stop: async () => {
          stopStarted();
          await stopGate;
        },
        destroy: async () => {
          destroys += 1;
        },
      } as any;
      const workspace = new Workspace({
        filesystem: new LocalFilesystem({ basePath: tempDir }),
        sandbox,
      });

      const stopping = workspace.stop();
      await stopStartedGate;
      const firstDestroy = workspace.destroy();
      const secondDestroy = workspace.destroy();
      releaseStop();
      await Promise.all([stopping, firstDestroy, secondDestroy]);

      expect(destroys).toBe(1);
      expect(workspace.status).toBe('destroyed');
    });

    it('should release the search index even when a resource fails to destroy', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
      });

      await workspace.index('/doc1.txt', 'The quick brown fox jumps over the lazy dog');

      // `callLifecycle` prefers the `_destroy` wrapper over `destroy`
      vi.spyOn(filesystem as any, '_destroy').mockRejectedValueOnce(new Error('fs teardown failed'));
      await expect(workspace.destroy()).rejects.toThrow('fs teardown failed');

      expect(await workspace.search('lazy')).toEqual([]);
    });

    it('should release loaded skills and reject skill access after destroy', async () => {
      await createSkillFixtures(tempDir);

      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({ filesystem, skills: ['skills'], bm25: true });
      const skills = workspace.skills!;

      await skills.list();
      expect((await workspace.search('travel')).length).toBeGreaterThan(0);

      await workspace.destroy();

      // The loaded skill sources must not stay reachable through the workspace,
      // and neither a fresh getter access nor a retained handle may reload them.
      expect((workspace as any)._skills).toBeUndefined();
      expect(() => workspace.skills).toThrow(WorkspaceNotReadyError);
      await expect(skills.list()).rejects.toThrow(WorkspaceNotReadyError);
      expect(await workspace.search('travel')).toEqual([]);
    });

    it('should reject search writes once the workspace is destroyed', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
      });

      await workspace.index('/doc1.txt', 'The quick brown fox jumps over the lazy dog');
      await workspace.destroy();

      // Without this guard a late caller could repopulate the index that
      // destroy() just released.
      await expect(workspace.index('/doc2.txt', 'a lazy cat sleeps all day')).rejects.toThrow(WorkspaceNotReadyError);
      expect(await workspace.search('lazy')).toEqual([]);
    });

    it('should keep rejecting search writes after a failed destroy', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
      });

      await workspace.index('/doc1.txt', 'The quick brown fox jumps over the lazy dog');

      vi.spyOn(filesystem as any, '_destroy').mockRejectedValueOnce(new Error('fs teardown failed'));
      await expect(workspace.destroy()).rejects.toThrow('fs teardown failed');

      // A failed teardown leaves status 'error', but the index has already been
      // released — writes must stay blocked rather than repopulating it.
      await expect(workspace.index('/doc2.txt', 'a lazy cat sleeps all day')).rejects.toThrow(WorkspaceNotReadyError);
      expect(await workspace.search('lazy')).toEqual([]);
    });
  });

  // ===========================================================================
  // Skills
  // ===========================================================================
  describe('skills', () => {
    it('should return undefined when no skills configured', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({ filesystem });
      expect(workspace.skills).toBeUndefined();
    });

    it('should allow skills without filesystem (via LocalSkillSource)', async () => {
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({
        sandbox,
        skills: ['/skills'],
      });

      // Skills should be available via LocalSkillSource
      expect(workspace.skills).toBeDefined();
    });

    it('should return undefined when no skills configured', async () => {
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({ sandbox });
      expect(workspace.skills).toBeUndefined();
    });

    it('should return skills instance when skills and filesystem configured', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        skills: ['/skills'],
      });
      expect(workspace.skills).toBeDefined();
    });

    it('should return same skills instance on repeated access', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        skills: ['/skills'],
      });

      const skills1 = workspace.skills;
      const skills2 = workspace.skills;
      expect(skills1).toBe(skills2);
    });

    describe('skillDescriptionOverflow', () => {
      const longDescription = 'Handles long descriptions. '.repeat(60).trim();

      beforeEach(async () => {
        expect(longDescription.length).toBeGreaterThan(1024);
        await fs.mkdir(path.join(tempDir, 'skills', 'verbose'), { recursive: true });
        await fs.writeFile(
          path.join(tempDir, 'skills', 'verbose', 'SKILL.md'),
          skillContent('verbose', longDescription),
        );
      });

      it('should skip a skill whose description is too long by default', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const workspace = new Workspace({ filesystem: new LocalFilesystem({ basePath: tempDir }), skills: ['skills'] });

        expect(await workspace.skills!.list()).toEqual([]);
        warn.mockRestore();
      });

      it("should load the full description and warn with 'warn'", async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const workspace = new Workspace({
          filesystem: new LocalFilesystem({ basePath: tempDir }),
          skills: ['skills'],
          skillDescriptionOverflow: 'warn',
        });

        const skill = await workspace.skills!.get('verbose');
        expect(skill?.description).toBe(longDescription);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('description'));
        warn.mockRestore();
      });

      it("should load the skill with a truncated description and warn with 'truncate'", async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const workspace = new Workspace({
          filesystem: new LocalFilesystem({ basePath: tempDir }),
          skills: ['skills'],
          skillDescriptionOverflow: 'truncate',
        });

        const skill = await workspace.skills!.get('verbose');
        expect(skill?.description).toBe(longDescription.slice(0, 1024));
        expect((await workspace.skills!.list()).map(s => s.description)).toEqual([longDescription.slice(0, 1024)]);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('truncated'));
        warn.mockRestore();
      });
    });

    describe('with a dynamic filesystem resolver', () => {
      let remoteDir: string;
      let hostDir: string;
      let originalCwd: string;

      beforeEach(async () => {
        remoteDir = await fs.mkdtemp(path.join(os.tmpdir(), 'skills-remote-'));
        hostDir = await fs.mkdtemp(path.join(os.tmpdir(), 'skills-host-'));
        await fs.mkdir(path.join(remoteDir, 'skills', 'demo'), { recursive: true });
        await fs.writeFile(
          path.join(remoteDir, 'skills', 'demo', 'SKILL.md'),
          skillContent('demo', 'a skill that lives in the resolved filesystem'),
        );
        // Control skill on the server's local disk that must never be discovered
        await fs.mkdir(path.join(hostDir, 'skills', 'leaked-from-local-disk'), { recursive: true });
        await fs.writeFile(
          path.join(hostDir, 'skills', 'leaked-from-local-disk', 'SKILL.md'),
          skillContent('leaked-from-local-disk', 'a skill that lives on the host disk'),
        );
        originalCwd = process.cwd();
        process.chdir(hostDir);
      });

      afterEach(async () => {
        process.chdir(originalCwd);
        await fs.rm(remoteDir, { recursive: true, force: true });
        await fs.rm(hostDir, { recursive: true, force: true });
      });

      it('discovers skills from the resolved filesystem, not the host disk', async () => {
        const remoteFs = new LocalFilesystem({ basePath: remoteDir });
        const resolver = vi.fn(async () => remoteFs);
        const workspace = new Workspace({
          filesystem: resolver,
          skills: ['skills'],
        });

        const requestContext = new RequestContext();
        const skills = await workspace.skills!.getScoped!({ requestContext });
        await skills.maybeRefresh({ requestContext });
        const listed = await skills.list();

        expect(listed.map(s => `${s.name} @ ${s.path}`)).toEqual(['demo @ skills/demo']);
        expect(resolver).toHaveBeenCalledWith({ requestContext });
        expect(await skills.get('leaked-from-local-disk')).toBeNull();
      });

      it('resolves skills per request when the resolver returns different filesystems', async () => {
        const tenantBDir = await fs.mkdtemp(path.join(os.tmpdir(), 'skills-tenant-b-'));
        await fs.mkdir(path.join(tenantBDir, 'skills', 'beta'), { recursive: true });
        await fs.writeFile(path.join(tenantBDir, 'skills', 'beta', 'SKILL.md'), skillContent('beta', 'tenant B only'));
        try {
          const fsA = new LocalFilesystem({ basePath: remoteDir });
          const fsB = new LocalFilesystem({ basePath: tenantBDir });
          const workspace = new Workspace({
            filesystem: ({ requestContext }) => (requestContext.get('tenant') === 'b' ? fsB : fsA),
            skills: ['skills'],
          });

          const ctxA = new RequestContext([['tenant', 'a']]);
          const ctxB = new RequestContext([['tenant', 'b']]);
          const [skillsA, skillsB] = await Promise.all([
            workspace.skills!.getScoped!({ requestContext: ctxA }),
            workspace.skills!.getScoped!({ requestContext: ctxB }),
          ]);

          expect((await skillsA.list()).map(s => s.name)).toEqual(['demo']);
          expect((await skillsB.list()).map(s => s.name)).toEqual(['beta']);
          expect(await skillsA.get('beta')).toBeNull();
          expect(await skillsB.get('demo')).toBeNull();

          // Same request context returns the same scoped view; same filesystem shares the view across requests
          expect(await workspace.skills!.getScoped!({ requestContext: ctxA })).toBe(skillsA);
          expect(await workspace.skills!.getScoped!({ requestContext: new RequestContext([['tenant', 'a']]) })).toBe(
            skillsA,
          );
        } finally {
          await fs.rm(tenantBDir, { recursive: true, force: true });
        }
      });

      it('isolates search results between resolved filesystems', async () => {
        const tenantBDir = await fs.mkdtemp(path.join(os.tmpdir(), 'skills-tenant-b-'));
        await fs.mkdir(path.join(tenantBDir, 'skills', 'demo'), { recursive: true });
        await fs.writeFile(
          path.join(tenantBDir, 'skills', 'demo', 'SKILL.md'),
          `---\nname: demo\ndescription: same-named skill\n---\n\nTenant B exclusive zebra content\n`,
        );
        try {
          const fsA = new LocalFilesystem({ basePath: remoteDir });
          const fsB = new LocalFilesystem({ basePath: tenantBDir });
          const workspace = new Workspace({
            filesystem: ({ requestContext }) => (requestContext.get('tenant') === 'b' ? fsB : fsA),
            skills: ['skills'],
          });

          const skillsA = await workspace.skills!.getScoped!({ requestContext: new RequestContext([['tenant', 'a']]) });
          const skillsB = await workspace.skills!.getScoped!({ requestContext: new RequestContext([['tenant', 'b']]) });
          await Promise.all([skillsA.list(), skillsB.list()]);

          expect((await skillsA.search('zebra')).map(r => r.skillName)).toEqual([]);
          expect((await skillsB.search('zebra')).map(r => r.skillName)).toEqual(['demo']);
        } finally {
          await fs.rm(tenantBDir, { recursive: true, force: true });
        }
      });

      it('serves direct calls through the resolver instead of the host disk', async () => {
        const remoteFs = new LocalFilesystem({ basePath: remoteDir });
        const workspace = new Workspace({
          filesystem: () => remoteFs,
          skills: ['skills'],
        });

        expect((await workspace.skills!.list()).map(s => s.name)).toEqual(['demo']);
        expect(await workspace.skills!.has('demo')).toBe(true);
        expect(await workspace.skills!.has('leaked-from-local-disk')).toBe(false);
      });

      it('keeps resolved skill documents out of unscoped workspace.search()', async () => {
        const tenantBDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-tenant-b-'));
        await fs.mkdir(path.join(tenantBDir, 'skills', 'secret'), { recursive: true });
        await fs.writeFile(
          path.join(tenantBDir, 'skills', 'secret', 'SKILL.md'),
          `---\nname: secret\ndescription: tenant b only\n---\n\nTenant B exclusive zebra content\n`,
        );
        try {
          const fsA = new LocalFilesystem({ basePath: remoteDir });
          const fsB = new LocalFilesystem({ basePath: tenantBDir });
          const workspace = new Workspace({
            filesystem: ({ requestContext }) => (requestContext.get('tenant') === 'b' ? fsB : fsA),
            skills: ['skills'],
            bm25: true,
          });

          const skillsB = await workspace.skills!.getScoped!({ requestContext: new RequestContext([['tenant', 'b']]) });
          await skillsB.list();
          expect((await skillsB.search('zebra')).map(r => r.skillName)).toEqual(['secret']);

          // Unscoped workspace search must not surface tenant B's skill content
          expect(await workspace.search('zebra')).toEqual([]);
        } finally {
          await fs.rm(tenantBDir, { recursive: true, force: true });
        }
      });

      it('never shares a skills view between distinct sources that carry the same id', async () => {
        const tenantBDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-tenant-b-'));
        await fs.mkdir(path.join(tenantBDir, 'skills', 'secret'), { recursive: true });
        await fs.writeFile(
          path.join(tenantBDir, 'skills', 'secret', 'SKILL.md'),
          `---\nname: secret\ndescription: tenant b only\n---\n\nTenant B content\n`,
        );
        try {
          const workspace = new Workspace({
            filesystem: ({ requestContext }) =>
              new LocalFilesystem({
                basePath: requestContext.get('tenant') === 'b' ? tenantBDir : remoteDir,
                id: 'fs',
              }),
            skills: ['skills'],
          });

          const skillsA = await workspace.skills!.getScoped!({ requestContext: new RequestContext([['tenant', 'a']]) });
          const skillsB = await workspace.skills!.getScoped!({ requestContext: new RequestContext([['tenant', 'b']]) });

          expect((await skillsA.list()).map(s => s.name)).toEqual(['demo']);
          expect((await skillsB.list()).map(s => s.name)).toEqual(['secret']);
        } finally {
          await fs.rm(tenantBDir, { recursive: true, force: true });
        }
      });

      it('bounds indexed documents when the resolver returns a fresh filesystem per request', async () => {
        const searchEngine = new SearchEngine({ bm25: true });
        const indexSpy = vi.spyOn(searchEngine, 'index');
        const removeSpy = vi.spyOn(searchEngine, 'remove');

        const skills = new ResolvedSourceWorkspaceSkills({
          source: () => new LocalFilesystem({ basePath: remoteDir }),
          skills: ['skills'],
          searchEngine,
          maxCachedSources: 2,
        });

        for (let i = 0; i < 5; i++) {
          const scoped = await skills.getScoped({ requestContext: new RequestContext() });
          await scoped.list();
        }

        // Each source indexes two documents per skill: the SKILL.md body and its name/description
        const indexedIds = new Set(indexSpy.mock.calls.map(([doc]) => doc.id));
        expect(indexedIds.size).toBe(10);
        // Three sources evicted → both of their documents removed
        expect(removeSpy).toHaveBeenCalledTimes(6);
        const removedIds = new Set(removeSpy.mock.calls.map(([id]) => id));
        for (const id of removedIds) expect(indexedIds.has(id)).toBe(true);
        expect([...removedIds].filter(id => id.endsWith(':SKILL.md#metadata'))).toHaveLength(3);

        const scoped = await skills.getScoped({ requestContext: new RequestContext() });
        expect((await scoped.search('demo')).map(r => r.skillName)).toEqual(['demo']);
      });

      it('keeps search working on a view that was evicted while still in use', async () => {
        const searchEngine = new SearchEngine({ bm25: true });
        const skills = new ResolvedSourceWorkspaceSkills({
          source: () => new LocalFilesystem({ basePath: remoteDir }),
          skills: ['skills'],
          searchEngine,
          maxCachedSources: 1,
        });

        const ctxA = new RequestContext();
        const viewA = await skills.getScoped({ requestContext: ctxA });
        await viewA.list();
        expect((await viewA.search('demo')).map(r => r.skillName)).toEqual(['demo']);

        // A second source evicts A and releases its search documents
        const viewB = await skills.getScoped({ requestContext: new RequestContext() });
        await viewB.list();
        // One skill per source, two documents each (body + name/description)
        expect(searchEngine.countByPrefix('skill-scope:')).toBe(2);

        // A retained view (and the request-context cache) still searches correctly…
        expect((await viewA.search('demo')).map(r => r.skillName)).toEqual(['demo']);
        const viewAAgain = await skills.getScoped({ requestContext: ctxA });
        expect((await viewAAgain.search('demo')).map(r => r.skillName)).toEqual(['demo']);
        // …and re-admission evicted B instead of growing the index
        expect(searchEngine.countByPrefix('skill-scope:')).toBe(2);

        // A refresh on the now-evicted B must not repopulate its namespace without re-admitting
        await viewB.refresh();
        expect(searchEngine.countByPrefix('skill-scope:')).toBe(2);
        expect((await viewB.search('demo')).map(r => r.skillName)).toEqual(['demo']);
        expect(searchEngine.countByPrefix('skill-scope:')).toBe(2);
      });

      it('returns to the cache bound after concurrent live views re-admit each other', async () => {
        // Multiple skills so a readmit loop can be interrupted by another view's eviction
        for (const name of ['alpha', 'beta', 'gamma']) {
          await fs.mkdir(path.join(remoteDir, 'skills', name), { recursive: true });
          await fs.writeFile(
            path.join(remoteDir, 'skills', name, 'SKILL.md'),
            `---\nname: ${name}\ndescription: ${name} skill\n---\n# ${name}\nzebra`,
          );
        }
        const searchEngine = new SearchEngine({ bm25: true });
        const skills = new ResolvedSourceWorkspaceSkills({
          source: () => new LocalFilesystem({ basePath: remoteDir }),
          skills: ['skills'],
          searchEngine,
          maxCachedSources: 1,
        });

        const views = await Promise.all(
          [1, 2, 3].map(() => skills.getScoped({ requestContext: new RequestContext() })),
        );
        await Promise.all(views.map(view => view.list()));
        const skillsPerSource = (await views[0]!.list()).length;

        for (let round = 0; round < 3; round++) {
          const results = await Promise.all(views.map(view => view.search('zebra')));
          expect(results.map(result => result.map(item => item.skillName).sort())).toEqual([
            ['alpha', 'beta', 'gamma'],
            ['alpha', 'beta', 'gamma'],
            ['alpha', 'beta', 'gamma'],
          ]);
        }

        // Only one source may hold documents once everything settles (two per skill)
        expect(searchEngine.countByPrefix('skill-scope:')).toBe(skillsPerSource * 2);
      });

      it('rejects a search engine that cannot remove evicted documents', () => {
        const searchEngine = {
          index: vi.fn(),
          search: vi.fn(),
          clear: vi.fn(),
        } as unknown as SearchEngine;

        expect(
          () =>
            new ResolvedSourceWorkspaceSkills({
              source: () => new LocalFilesystem({ basePath: remoteDir }),
              skills: ['skills'],
              searchEngine,
            }),
        ).toThrow('searchEngine must implement remove()');
      });

      it('rejects invalid maxCachedSources', () => {
        for (const maxCachedSources of [Number.NaN, Number.POSITIVE_INFINITY, 0, -3, 1.5]) {
          expect(
            () =>
              new ResolvedSourceWorkspaceSkills({
                source: () => new LocalFilesystem({ basePath: remoteDir }),
                skills: ['skills'],
                maxCachedSources,
              }),
          ).toThrow(RangeError);
        }
      });
    });

    it('honors topK for unscoped documents when scoped skill documents outrank them', async () => {
      const tenantDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-topk-'));
      await fs.mkdir(path.join(tenantDir, 'skills'), { recursive: true });
      for (let i = 0; i < 5; i++) {
        await fs.mkdir(path.join(tenantDir, 'skills', `zebra-${i}`), { recursive: true });
        await fs.writeFile(
          path.join(tenantDir, 'skills', `zebra-${i}`, 'SKILL.md'),
          `---\nname: zebra-${i}\ndescription: zebra zebra zebra\n---\n\nzebra zebra zebra zebra\n`,
        );
      }
      try {
        const workspace = new Workspace({
          filesystem: () => new LocalFilesystem({ basePath: tenantDir }),
          skills: ['skills'],
          bm25: true,
        });
        // Index scoped skill documents that strongly match the query
        await (await workspace.skills!.getScoped!({ requestContext: new RequestContext() })).list();
        // Two plain workspace documents that match more weakly
        await workspace.index('doc-1', 'a zebra note');
        await workspace.index('doc-2', 'another zebra note');

        const results = await workspace.search('zebra', { topK: 2 });
        expect(results.map(r => r.id).sort()).toEqual(['doc-1', 'doc-2']);
      } finally {
        await fs.rm(tenantDir, { recursive: true, force: true });
      }
    });

    it('excludes persisted scoped skill vectors before applying topK', async () => {
      const persistedVectors = [
        {
          id: 'scoped-skill',
          score: 1,
          metadata: { id: 'scoped-skill', text: 'zebra zebra zebra', skillScope: 'owner-previous/source-0' },
        },
        {
          id: 'workspace-doc',
          score: 0.5,
          metadata: { id: 'workspace-doc', text: 'zebra note', category: 'docs' },
        },
      ];
      const query = vi.fn(async ({ topK, filter }: { topK: number; filter?: Record<string, any> }) => {
        const branches = filter?.$and ?? [filter];
        const excludesScoped = branches.some((branch: Record<string, any>) => branch?.skillScope?.$exists === false);
        const category = branches.find((branch: Record<string, any>) => branch?.category)?.category;
        return persistedVectors
          .filter(result => !excludesScoped || result.metadata.skillScope === undefined)
          .filter(result => category === undefined || result.metadata.category === category)
          .slice(0, topK);
      });
      const workspace = new Workspace({
        filesystem: new LocalFilesystem({ basePath: tempDir }),
        vectorStore: {
          id: 'persistent-vector-store',
          query,
          upsert: vi.fn(async () => []),
          deleteVector: vi.fn(async () => {}),
        } as any,
        embedder: vi.fn(async () => [0.1, 0.2, 0.3]),
      });

      const results = await workspace.search('zebra', {
        mode: 'vector',
        topK: 1,
        filter: { category: 'docs' },
      });

      expect(results.map(result => result.id)).toEqual(['workspace-doc']);
      expect(query).toHaveBeenCalledWith(
        expect.objectContaining({
          topK: 1,
          filter: { $and: [{ category: 'docs' }, { skillScope: { $exists: false } }] },
        }),
      );
    });

    it('should de-duplicate symlinked skill aliases when workspace skills use LocalFilesystem as the source', async () => {
      await fs.mkdir(path.join(tempDir, '.agents', 'skills', 'mastra'), { recursive: true });
      await fs.writeFile(
        path.join(tempDir, '.agents', 'skills', 'mastra', 'SKILL.md'),
        skillContent('mastra', 'helping with Mastra development'),
      );
      await fs.mkdir(path.join(tempDir, '.claude', 'skills'), { recursive: true });
      await fs.symlink(
        path.join(tempDir, '.agents', 'skills', 'mastra'),
        path.join(tempDir, '.claude', 'skills', 'mastra'),
      );

      const filesystem = new LocalFilesystem({
        basePath: tempDir,
      });
      const workspace = new Workspace({
        filesystem,
        skills: ['.claude/skills', '.agents/skills'],
      });

      await expect(workspace.skills!.list()).resolves.toMatchObject([
        { name: 'mastra', path: '.agents/skills/mastra' },
      ]);
      await expect(workspace.skills!.get('mastra')).resolves.toMatchObject({
        name: 'mastra',
        path: expect.stringMatching(/\/mastra$/),
      });
    });

    it('should list a skill through an allowed symlink root that points outside the workspace', async () => {
      const externalSkillRoot = await fs.mkdtemp(path.join(tempDir, 'external-skill-root-'));
      await fs.mkdir(path.join(externalSkillRoot, 'linked-tool'), { recursive: true });
      await fs.writeFile(
        path.join(externalSkillRoot, 'linked-tool', 'SKILL.md'),
        skillContent('linked-tool', 'Query GitHub PR activity from a linked skill'),
      );
      await fs.mkdir(path.join(tempDir, '.mastracode', 'skills'), { recursive: true });
      await fs.symlink(
        path.join(externalSkillRoot, 'linked-tool'),
        path.join(tempDir, '.mastracode', 'skills', 'linked-tool'),
      );

      const workspace = new Workspace({
        filesystem: new LocalFilesystem({
          basePath: tempDir,
          allowedPaths: [path.join(tempDir, '.mastracode', 'skills')],
        }),
        skills: ['.mastracode/skills'],
      });

      await expect(workspace.skills!.list()).resolves.toMatchObject([
        { name: 'linked-tool', path: '.mastracode/skills/linked-tool' },
      ]);
      await expect(workspace.skills!.get('linked-tool')).resolves.toMatchObject({
        name: 'linked-tool',
        path: '.mastracode/skills/linked-tool',
      });
    });

    // =========================================================================
    // Skills + search interaction (regression tests for shared SearchEngine)
    // =========================================================================

    describe('search with skills configured', () => {
      beforeEach(async () => {
        await createDocsFixtures(tempDir);
        await createSkillFixtures(tempDir);
      });

      it('should search with plain autoIndexPaths and skills', async () => {
        const workspace = new Workspace({
          filesystem: new LocalFilesystem({ basePath: tempDir }),
          bm25: true,
          autoIndexPaths: ['docs'],
          skills: ['skills'],
        });

        await workspace.init();

        const results = await workspace.search('London');
        expect(results.length).toBeGreaterThan(0);
        expect(results.some(r => r.id.includes('london'))).toBe(true);

        await workspace.destroy();
      });

      it('should search with glob autoIndexPaths and skills', async () => {
        const workspace = new Workspace({
          filesystem: new LocalFilesystem({ basePath: tempDir }),
          bm25: true,
          autoIndexPaths: ['docs/**/*.md'],
          skills: ['skills'],
        });

        await workspace.init();

        const results = await workspace.search('London');
        expect(results.length).toBeGreaterThan(0);
        expect(results.some(r => r.id.includes('london'))).toBe(true);

        // Should NOT include .txt files
        const overviewResults = await workspace.search('travel guide worldwide');
        expect(overviewResults.every(r => r.id.endsWith('.md'))).toBe(true);

        await workspace.destroy();
      });

      it('should find content from multiple subdirectories with skills', async () => {
        const workspace = new Workspace({
          filesystem: new LocalFilesystem({ basePath: tempDir }),
          bm25: true,
          autoIndexPaths: ['docs'],
          skills: ['skills'],
        });

        await workspace.init();

        const londonResults = await workspace.search('Tower London Big Ben');
        expect(londonResults.length).toBeGreaterThan(0);

        const tokyoResults = await workspace.search('Shibuya Senso temple');
        expect(tokyoResults.length).toBeGreaterThan(0);

        await workspace.destroy();
      });

      it('should preserve auto-indexed content after accessing skills.list()', async () => {
        const workspace = new Workspace({
          filesystem: new LocalFilesystem({ basePath: tempDir }),
          bm25: true,
          autoIndexPaths: ['docs'],
          skills: ['skills'],
        });

        await workspace.init();

        const resultsBefore = await workspace.search('London');
        expect(resultsBefore.length).toBeGreaterThan(0);

        // Access skills (triggers lazy initialization via #ensureInitialized)
        const skillsList = await workspace.skills!.list();
        expect(skillsList.length).toBe(2);

        // Search should STILL work after skills initialization
        const resultsAfter = await workspace.search('London');
        expect(resultsAfter.length).toBeGreaterThan(0);

        await workspace.destroy();
      });

      it('should preserve auto-indexed content after skills.search()', async () => {
        const workspace = new Workspace({
          filesystem: new LocalFilesystem({ basePath: tempDir }),
          bm25: true,
          autoIndexPaths: ['docs'],
          skills: ['skills'],
        });

        await workspace.init();

        // Search skills (triggers skills initialization + skill search)
        const skillResults = await workspace.skills!.search('travel');
        expect(skillResults).toBeDefined();

        // Workspace search should STILL work
        const resultsAfter = await workspace.search('London');
        expect(resultsAfter.length).toBeGreaterThan(0);

        await workspace.destroy();
      });

      it('should preserve auto-indexed content after skills.refresh()', async () => {
        const workspace = new Workspace({
          filesystem: new LocalFilesystem({ basePath: tempDir }),
          bm25: true,
          autoIndexPaths: ['docs'],
          skills: ['skills'],
        });

        await workspace.init();

        const resultsBefore = await workspace.search('London');
        expect(resultsBefore.length).toBeGreaterThan(0);

        // Trigger skills refresh (this is the destructive operation)
        await workspace.skills!.refresh();

        // Search should STILL work after refresh
        const resultsAfter = await workspace.search('London');
        expect(resultsAfter.length).toBeGreaterThan(0);
        expect(resultsAfter.some(r => r.id.includes('london'))).toBe(true);

        await workspace.destroy();
      });

      it('should preserve auto-indexed content after skills.maybeRefresh()', async () => {
        const workspace = new Workspace({
          filesystem: new LocalFilesystem({ basePath: tempDir }),
          bm25: true,
          autoIndexPaths: ['docs'],
          skills: ['skills'],
        });

        await workspace.init();

        const resultsBefore = await workspace.search('London');
        expect(resultsBefore.length).toBeGreaterThan(0);

        // Trigger maybeRefresh (called by SkillsProcessor on step 0)
        await workspace.skills!.maybeRefresh();

        // Search should STILL work
        const resultsAfter = await workspace.search('London');
        expect(resultsAfter.length).toBeGreaterThan(0);

        await workspace.destroy();
      });

      it('should preserve search after skills refresh with stale detection', async () => {
        const workspace = new Workspace({
          filesystem: new LocalFilesystem({ basePath: tempDir }),
          bm25: true,
          autoIndexPaths: ['docs'],
          skills: ['skills'],
        });

        await workspace.init();

        // Initialize skills
        await workspace.skills!.list();

        // Wait for staleness cooldown to expire
        await new Promise(resolve => setTimeout(resolve, 2100));

        // Modify a skill to trigger staleness
        await fs.writeFile(
          path.join(tempDir, 'skills', 'travel-tips', 'SKILL.md'),
          skillContent('travel-tips', 'updated travel tips and recommendations'),
        );

        // Touch the skill directory to update mtime
        const now = new Date();
        await fs.utimes(path.join(tempDir, 'skills', 'travel-tips'), now, now);

        // maybeRefresh should detect staleness and call refresh()
        await workspace.skills!.maybeRefresh();

        // Search should STILL work (this is the key test)
        const resultsAfter = await workspace.search('London');
        expect(resultsAfter.length).toBeGreaterThan(0);
        expect(resultsAfter.some(r => r.id.includes('london'))).toBe(true);

        await workspace.destroy();
      });

      it('should preserve manually indexed content after skills.refresh()', async () => {
        const workspace = new Workspace({
          filesystem: new LocalFilesystem({ basePath: tempDir }),
          bm25: true,
          skills: ['skills'],
        });

        // Manually index content (no autoIndexPaths)
        await workspace.index('custom-doc', 'London has amazing historical landmarks and museums');

        // Initialize then refresh skills
        await workspace.skills!.list();
        await workspace.skills!.refresh();

        // Manual index should still be searchable
        const results = await workspace.search('London landmarks');
        expect(results.length).toBeGreaterThan(0);
        expect(results.some(r => r.id === 'custom-doc')).toBe(true);

        await workspace.destroy();
      });

      it('should find skill content via workspace.skills.search()', async () => {
        const workspace = new Workspace({
          filesystem: new LocalFilesystem({ basePath: tempDir }),
          bm25: true,
          autoIndexPaths: ['docs'],
          skills: ['skills'],
        });

        await workspace.init();

        // Skills search should find skill content
        const results = await workspace.skills!.search('travel tips');
        expect(results.length).toBeGreaterThan(0);

        await workspace.destroy();
      });

      it('should find both workspace and skill content after init + skills access', async () => {
        const workspace = new Workspace({
          filesystem: new LocalFilesystem({ basePath: tempDir }),
          bm25: true,
          autoIndexPaths: ['docs'],
          skills: ['skills'],
        });

        await workspace.init();

        // Access skills to trigger initialization
        await workspace.skills!.list();

        // Should find workspace content
        const workspaceResults = await workspace.search('London Tower');
        expect(workspaceResults.length).toBeGreaterThan(0);

        // Should find skill content via skills.search
        const skillResults = await workspace.skills!.search('travel tips');
        expect(skillResults.length).toBeGreaterThan(0);

        await workspace.destroy();
      });
    });
  });

  // ===========================================================================
  // Lifecycle
  // ===========================================================================
  describe('lifecycle', () => {
    it('should initialize workspace', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({ filesystem, sandbox });

      await workspace.init();

      expect(workspace.status).toBe('ready');

      await workspace.destroy();
    });

    it('should destroy workspace', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({ filesystem, sandbox });

      await workspace.init();
      await workspace.destroy();

      expect(workspace.status).toBe('destroyed');
    });
  });

  // ===========================================================================
  // Info
  // ===========================================================================
  describe('getInfo', () => {
    it('should return workspace info', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({ filesystem, sandbox });

      const info = await workspace.getInfo();

      expect(info.id).toBe(workspace.id);
      expect(info.name).toBe(workspace.name);
      expect(info.status).toBe('pending');
      expect(info.filesystem?.provider).toBe('local');
      expect(info.sandbox?.provider).toBe('local');
    });

    it('should return info without sandbox when not configured', async () => {
      const filesystem = new LocalFilesystem({
        basePath: tempDir,
      });
      const workspace = new Workspace({ filesystem });

      const info = await workspace.getInfo();

      expect(info.filesystem).toBeDefined();
      expect(info.sandbox).toBeUndefined();
    });
  });

  // ===========================================================================
  // getInstructions
  // ===========================================================================
  describe('getInstructions', () => {
    it('should return filesystem instructions when only filesystem configured', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({ filesystem });

      const instructions = workspace.getInstructions();

      expect(instructions).toContain('Local filesystem');
      expect(instructions).not.toContain('command execution');
    });

    it('should return sandbox instructions when only sandbox configured', async () => {
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({ sandbox });

      const instructions = workspace.getInstructions();

      expect(instructions).toContain('Local command execution');
      expect(instructions).toContain(tempDir);
    });

    it('should return both sandbox and filesystem instructions', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({ filesystem, sandbox });

      const instructions = workspace.getInstructions();

      expect(instructions).toContain('Local command execution');
      expect(instructions).toContain('Local filesystem');
    });

    it('should classify mounted filesystems by mount state', async () => {
      // Create a workspace with a mock sandbox that has mounts in different states
      const mockMountEntries = new Map([
        [
          '/mounted',
          {
            filesystem: { provider: 'local', displayName: 'LocalFS', readOnly: false } as any,
            state: 'mounted' as const,
          },
        ],
        [
          '/pending',
          {
            filesystem: { provider: 's3', displayName: 'S3Bucket', readOnly: true } as any,
            state: 'pending' as const,
          },
        ],
        [
          '/error',
          {
            filesystem: { provider: 'r2', displayName: '', readOnly: false } as any,
            state: 'error' as const,
          },
        ],
      ]);

      const mockSandbox = {
        provider: 'e2b',
        status: 'running',
        executeCommand: vi.fn(),
        getInstructions: () => 'Cloud sandbox. Working directory: /home/user.',
        mounts: { entries: mockMountEntries },
      } as any;

      const workspace = new Workspace({
        filesystem: new LocalFilesystem({ basePath: tempDir }),
        sandbox: mockSandbox,
      });

      const instructions = workspace.getInstructions();

      // Sandbox-level instructions should be present
      expect(instructions).toContain('Cloud sandbox');

      // Mounted filesystem should be listed as sandbox-accessible
      expect(instructions).toContain('Sandbox-mounted filesystems');
      expect(instructions).toContain('/mounted: LocalFS (read-write)');

      // Pending and error mounts should be listed as workspace-only
      expect(instructions).toContain('Workspace-only filesystems');
      expect(instructions).toContain('/pending: S3Bucket (read-only)');
      expect(instructions).toContain('/error: r2 (read-write)');
    });

    it('should fall back to fs instructions when sandbox has no mounts', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({ filesystem, sandbox });

      const instructions = workspace.getInstructions();

      // No mounts → falls back to fs-level instructions
      expect(instructions).toContain('Local filesystem');
      expect(instructions).toContain('Local command execution');
    });

    it('should return empty string when workspace has no instructions', async () => {
      const mockSandbox = {
        provider: 'custom',
        status: 'running',
        executeCommand: vi.fn(),
      } as any;

      const workspace = new Workspace({ sandbox: mockSandbox });

      expect(workspace.getInstructions()).toBe('');
    });

    it('should pass requestContext to filesystem getInstructions', async () => {
      const ctx = new RequestContext([['locale', 'fr']]);
      const filesystem = new LocalFilesystem({
        basePath: tempDir,
        instructions: ({ defaultInstructions, requestContext }: any) => {
          return `${defaultInstructions} locale=${requestContext?.get('locale')}`;
        },
      });
      const workspace = new Workspace({ filesystem });

      const instructions = workspace.getInstructions({ requestContext: ctx });
      expect(instructions).toContain('locale=fr');
      expect(instructions).toContain('Local filesystem');
    });

    it('should pass requestContext to sandbox getInstructions', async () => {
      const ctx = new RequestContext([['tenant', 'acme']]);
      const sandbox = new LocalSandbox({
        workingDirectory: tempDir,
        instructions: ({ defaultInstructions, requestContext }: any) => {
          return `${defaultInstructions} tenant=${requestContext?.get('tenant')}`;
        },
      });
      const workspace = new Workspace({ sandbox });

      const instructions = workspace.getInstructions({ requestContext: ctx });
      expect(instructions).toContain('tenant=acme');
      expect(instructions).toContain('Local command execution');
    });
  });

  // ===========================================================================
  // Path Context (deprecated — kept for backward compat)
  // ===========================================================================
  describe('getPathContext', () => {
    it('should combine instructions from both filesystem and sandbox', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });

      const workspace = new Workspace({ filesystem, sandbox });

      const context = workspace.getPathContext();

      expect(context.filesystem?.provider).toBe('local');
      expect(context.filesystem?.basePath).toBe(tempDir);
      expect(context.sandbox?.provider).toBe('local');
      expect(context.sandbox?.workingDirectory).toBe(tempDir);
      expect(context.instructions).toContain('Local filesystem');
      expect(context.instructions).toContain('Local command execution');
    });

    it('should return only filesystem instructions when no sandbox configured', async () => {
      const filesystem = new LocalFilesystem({
        basePath: tempDir,
      });
      const workspace = new Workspace({ filesystem });

      const context = workspace.getPathContext();

      expect(context.filesystem?.provider).toBe('local');
      expect(context.sandbox).toBeUndefined();
      expect(context.instructions).toContain('Local filesystem');
      expect(context.instructions).not.toContain('command execution');
    });

    it('should return only sandbox instructions when no filesystem configured', async () => {
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({ sandbox });

      const context = workspace.getPathContext();

      expect(context.filesystem).toBeUndefined();
      expect(context.sandbox?.provider).toBe('local');
      expect(context.instructions).toContain('Local command execution');
    });
  });

  // ===========================================================================
  // Error Classes
  // ===========================================================================
  describe('error classes', () => {
    it('should create WorkspaceError with code', async () => {
      const error = new WorkspaceError('Test error', 'TEST_CODE', 'ws-123');

      expect(error.message).toBe('Test error');
      expect(error.code).toBe('TEST_CODE');
      expect(error.workspaceId).toBe('ws-123');
      expect(error.name).toBe('WorkspaceError');
    });

    it('should create FilesystemNotAvailableError', async () => {
      const error = new FilesystemNotAvailableError();

      expect(error.code).toBe('NO_FILESYSTEM');
      expect(error.name).toBe('FilesystemNotAvailableError');
    });

    it('should create SandboxNotAvailableError', async () => {
      const error = new SandboxNotAvailableError();

      expect(error.code).toBe('NO_SANDBOX');
      expect(error.name).toBe('SandboxNotAvailableError');
    });

    it('should create SearchNotAvailableError', async () => {
      const error = new SearchNotAvailableError();

      expect(error.code).toBe('NO_SEARCH');
      expect(error.name).toBe('SearchNotAvailableError');
    });
  });

  // ===========================================================================
  // getToolsConfig
  // ===========================================================================
  describe('getToolsConfig', () => {
    it('should return undefined when no tools config provided', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({ filesystem });

      expect(workspace.getToolsConfig()).toBeUndefined();
    });

    it('should return tools config when provided', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const toolsConfig = {
        mastra_workspace_read_file: { enabled: true, requireApproval: false },
        mastra_workspace_write_file: { enabled: true, requireApproval: true },
      };
      const workspace = new Workspace({ filesystem, tools: toolsConfig });

      expect(workspace.getToolsConfig()).toBe(toolsConfig);
    });
  });

  // ===========================================================================
  // setToolsConfig
  // ===========================================================================
  describe('setToolsConfig', () => {
    it('should disable tools excluded by config on next createWorkspaceTools call', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({ filesystem });

      // All tools available initially
      const toolsBefore = await createWorkspaceTools(workspace);
      expect(toolsBefore[WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE]).toBeDefined();
      expect(toolsBefore[WORKSPACE_TOOLS.FILESYSTEM.EDIT_FILE]).toBeDefined();

      // Disable write and edit tools
      workspace.setToolsConfig({
        mastra_workspace_write_file: { enabled: false },
        mastra_workspace_edit_file: { enabled: false },
      });

      const toolsAfter = await createWorkspaceTools(workspace);
      expect(toolsAfter[WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE]).toBeUndefined();
      expect(toolsAfter[WORKSPACE_TOOLS.FILESYSTEM.EDIT_FILE]).toBeUndefined();
      // Other tools still available
      expect(toolsAfter[WORKSPACE_TOOLS.FILESYSTEM.READ_FILE]).toBeDefined();
    });

    it('should re-enable all tools when config is cleared', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        tools: { mastra_workspace_write_file: { enabled: false } },
      });

      // Write tool disabled initially
      const toolsBefore = await createWorkspaceTools(workspace);
      expect(toolsBefore[WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE]).toBeUndefined();

      // Clear config — all tools re-enabled
      workspace.setToolsConfig(undefined);

      const toolsAfter = await createWorkspaceTools(workspace);
      expect(toolsAfter[WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE]).toBeDefined();
    });

    it('should replace existing config entirely', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        tools: { mastra_workspace_write_file: { enabled: false } },
      });

      // Write disabled, edit enabled
      const tools1 = await createWorkspaceTools(workspace);
      expect(tools1[WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE]).toBeUndefined();
      expect(tools1[WORKSPACE_TOOLS.FILESYSTEM.EDIT_FILE]).toBeDefined();

      // Replace: now edit disabled, write re-enabled
      workspace.setToolsConfig({
        mastra_workspace_edit_file: { enabled: false },
      });

      const tools2 = await createWorkspaceTools(workspace);
      expect(tools2[WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE]).toBeDefined();
      expect(tools2[WORKSPACE_TOOLS.FILESYSTEM.EDIT_FILE]).toBeUndefined();
    });
  });

  // ===========================================================================
  // __setLogger
  // ===========================================================================
  describe('__setLogger', () => {
    it('should propagate logger to MastraFilesystem', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const spy = vi.spyOn(filesystem, '__setLogger');
      const workspace = new Workspace({ filesystem });

      const mockLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any;
      workspace.__setLogger(mockLogger);

      expect(spy).toHaveBeenCalledWith(mockLogger);
    });

    it('should propagate logger to MastraSandbox', async () => {
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const spy = vi.spyOn(sandbox, '__setLogger');
      const workspace = new Workspace({ sandbox });

      const mockLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any;
      workspace.__setLogger(mockLogger);

      expect(spy).toHaveBeenCalledWith(mockLogger);
    });

    it('should propagate logger to both providers', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const fsSpy = vi.spyOn(filesystem, '__setLogger');
      const sbSpy = vi.spyOn(sandbox, '__setLogger');
      const workspace = new Workspace({ filesystem, sandbox });

      const mockLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any;
      workspace.__setLogger(mockLogger);

      expect(fsSpy).toHaveBeenCalledWith(mockLogger);
      expect(sbSpy).toHaveBeenCalledWith(mockLogger);
    });

    it('should not throw for non-Mastra filesystem providers', async () => {
      // A plain object implementing WorkspaceFilesystem (not extending MastraFilesystem)
      const plainFs = {
        id: 'plain',
        name: 'Plain',
        provider: 'plain',
        status: 'ready',
        readFile: vi.fn(),
        writeFile: vi.fn(),
        appendFile: vi.fn(),
        deleteFile: vi.fn(),
        copyFile: vi.fn(),
        moveFile: vi.fn(),
        mkdir: vi.fn(),
        rmdir: vi.fn(),
        readdir: vi.fn(),
        exists: vi.fn(),
        stat: vi.fn(),
      } as any;
      const workspace = new Workspace({ filesystem: plainFs });

      const mockLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any;
      // Should not throw
      expect(() => workspace.__setLogger(mockLogger)).not.toThrow();
    });
  });

  // ===========================================================================
  // Auto-indexing (rebuildSearchIndex via init)
  // ===========================================================================
  describe('auto-indexing', () => {
    it('should rebuild configured autoIndexPaths without starting the sandbox', async () => {
      await fs.mkdir(path.join(tempDir, 'docs'), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'docs', 'readme.txt'), 'Welcome to the project');

      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const startSpy = vi.spyOn(sandbox, 'start');
      const workspace = new Workspace({
        filesystem,
        sandbox,
        bm25: true,
        autoIndexPaths: ['docs'],
      });

      await workspace.rebuildSearchIndex();

      const results = await workspace.search('project');
      expect(results.some(r => r.id === 'docs/readme.txt')).toBe(true);
      expect(startSpy).not.toHaveBeenCalled();

      await workspace.destroy();
    });

    it('should use explicit paths instead of configured autoIndexPaths when rebuilding', async () => {
      await fs.mkdir(path.join(tempDir, 'docs'), { recursive: true });
      await fs.mkdir(path.join(tempDir, 'support'), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'docs', 'api.txt'), 'API reference documentation');
      await fs.writeFile(path.join(tempDir, 'support', 'faq.txt'), 'Frequently asked questions');

      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
        autoIndexPaths: ['docs'],
      });

      await workspace.rebuildSearchIndex(['support']);

      const faqResults = await workspace.search('frequently asked');
      expect(faqResults.some(r => r.id === 'support/faq.txt')).toBe(true);

      const docsResults = await workspace.search('API reference');
      expect(docsResults.some(r => r.id === 'docs/api.txt')).toBe(false);

      await workspace.destroy();
    });

    it('should auto-index files during init when autoIndexPaths configured', async () => {
      // Create test files on disk
      await fs.mkdir(path.join(tempDir, 'docs'), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'docs', 'readme.txt'), 'Welcome to the project');
      await fs.writeFile(path.join(tempDir, 'docs', 'guide.txt'), 'Installation guide for users');

      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
        autoIndexPaths: ['docs'],
      });

      await workspace.init();

      // Files should be searchable after init
      const results = await workspace.search('project');
      expect(results.length).toBeGreaterThan(0);
      expect(results.some(r => r.id === 'docs/readme.txt')).toBe(true);

      await workspace.destroy();
    });

    it('should auto-index files from multiple paths', async () => {
      await fs.mkdir(path.join(tempDir, 'docs'), { recursive: true });
      await fs.mkdir(path.join(tempDir, 'support'), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'docs', 'api.txt'), 'API reference documentation');
      await fs.writeFile(path.join(tempDir, 'support', 'faq.txt'), 'Frequently asked questions');

      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
        autoIndexPaths: ['docs', 'support'],
      });

      await workspace.init();

      const docsResults = await workspace.search('API reference');
      expect(docsResults.some(r => r.id === 'docs/api.txt')).toBe(true);

      const faqResults = await workspace.search('frequently asked');
      expect(faqResults.some(r => r.id === 'support/faq.txt')).toBe(true);

      await workspace.destroy();
    });

    it('should skip non-existent autoIndexPaths gracefully', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
        autoIndexPaths: ['nonexistent'],
      });

      // Should not throw
      await workspace.init();
      expect(workspace.status).toBe('ready');

      await workspace.destroy();
    });

    it('should recursively index nested directories', async () => {
      await fs.mkdir(path.join(tempDir, 'docs', 'nested'), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'docs', 'top.txt'), 'Top level file');
      await fs.writeFile(path.join(tempDir, 'docs', 'nested', 'deep.txt'), 'Deeply nested content');

      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
        autoIndexPaths: ['docs'],
      });

      await workspace.init();

      const results = await workspace.search('nested content');
      expect(results.some(r => r.id === 'docs/nested/deep.txt')).toBe(true);

      await workspace.destroy();
    });

    it('should auto-index only matching files when autoIndexPaths uses glob pattern', async () => {
      await fs.mkdir(path.join(tempDir, 'docs'), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'docs', 'readme.md'), 'Welcome to the project');
      await fs.writeFile(path.join(tempDir, 'docs', 'guide.md'), 'Installation guide for users');
      await fs.writeFile(path.join(tempDir, 'docs', 'notes.txt'), 'Internal notes');

      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
        autoIndexPaths: ['docs/**/*.md'],
      });

      await workspace.init();

      // .md files should be searchable
      const mdResults = await workspace.search('project');
      expect(mdResults.some(r => r.id === 'docs/readme.md')).toBe(true);

      // .txt files should NOT be indexed
      const txtResults = await workspace.search('Internal notes');
      expect(txtResults.some(r => r.id === 'docs/notes.txt')).toBe(false);

      await workspace.destroy();
    });

    it('should support plain paths alongside glob patterns in autoIndexPaths', async () => {
      await fs.mkdir(path.join(tempDir, 'docs'), { recursive: true });
      await fs.mkdir(path.join(tempDir, 'support'), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'docs', 'api.md'), 'API reference documentation');
      await fs.writeFile(path.join(tempDir, 'docs', 'changelog.txt'), 'Changelog text');
      await fs.writeFile(path.join(tempDir, 'support', 'faq.txt'), 'Frequently asked questions');
      await fs.writeFile(path.join(tempDir, 'support', 'guide.md'), 'Support guide markdown');

      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
        // Mix of plain path and glob pattern
        autoIndexPaths: ['support', 'docs/**/*.md'],
      });

      await workspace.init();

      // /support is a plain path — all files indexed
      const faqResults = await workspace.search('frequently asked');
      expect(faqResults.some(r => r.id === 'support/faq.txt')).toBe(true);

      const guideResults = await workspace.search('Support guide');
      expect(guideResults.some(r => r.id === 'support/guide.md')).toBe(true);

      // /docs/**/*.md is a glob — only .md files indexed
      const apiResults = await workspace.search('API reference');
      expect(apiResults.some(r => r.id === 'docs/api.md')).toBe(true);

      const changelogResults = await workspace.search('Changelog text');
      expect(changelogResults.some(r => r.id === 'docs/changelog.txt')).toBe(false);

      await workspace.destroy();
    });

    it('should handle glob pattern with non-existent base gracefully', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
        autoIndexPaths: ['nonexistent/**/*.md'],
      });

      // Should not throw
      await workspace.init();
      expect(workspace.status).toBe('ready');

      await workspace.destroy();
    });

    it('should auto-index with ./ prefixed glob patterns', async () => {
      await fs.mkdir(path.join(tempDir, 'docs'), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'docs', 'readme.md'), 'Welcome markdown');
      await fs.writeFile(path.join(tempDir, 'docs', 'notes.txt'), 'Plain text notes');

      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
        autoIndexPaths: ['./docs/**/*.md'],
      });

      await workspace.init();

      // .md files should be searchable (IDs retain the ./ prefix from the glob base)
      const mdResults = await workspace.search('Welcome markdown');
      expect(mdResults.some(r => r.id === './docs/readme.md')).toBe(true);

      // .txt files should NOT be indexed
      const txtResults = await workspace.search('Plain text notes');
      expect(txtResults.some(r => r.id === './docs/notes.txt')).toBe(false);

      await workspace.destroy();
    });

    it('should auto-index with brace expansion patterns', async () => {
      await fs.mkdir(path.join(tempDir, 'docs'), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'docs', 'readme.md'), 'Markdown content');
      await fs.writeFile(path.join(tempDir, 'docs', 'notes.txt'), 'Text content');
      await fs.writeFile(path.join(tempDir, 'docs', 'image.png'), 'binary data');

      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
        autoIndexPaths: ['docs/**/*.{md,txt}'],
      });

      await workspace.init();

      const mdResults = await workspace.search('Markdown content');
      expect(mdResults.some(r => r.id === 'docs/readme.md')).toBe(true);

      const txtResults = await workspace.search('Text content');
      expect(txtResults.some(r => r.id === 'docs/notes.txt')).toBe(true);

      // .png should NOT be indexed
      const pngResults = await workspace.search('binary data');
      expect(pngResults.some(r => r.id === 'docs/image.png')).toBe(false);

      await workspace.destroy();
    });

    it('should auto-index with deeply nested glob patterns', async () => {
      await fs.mkdir(path.join(tempDir, 'docs', 'api', 'v2'), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'docs', 'api', 'v2', 'endpoints.md'), 'API v2 endpoints');
      await fs.writeFile(path.join(tempDir, 'docs', 'api', 'overview.md'), 'API overview');
      await fs.writeFile(path.join(tempDir, 'docs', 'readme.md'), 'Top-level readme');

      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
        autoIndexPaths: ['docs/api/**/*.md'],
      });

      await workspace.init();

      // Files under /docs/api/ should be indexed
      const v2Results = await workspace.search('API v2 endpoints');
      expect(v2Results.some(r => r.id === 'docs/api/v2/endpoints.md')).toBe(true);

      const overviewResults = await workspace.search('API overview');
      expect(overviewResults.some(r => r.id === 'docs/api/overview.md')).toBe(true);

      // File outside /docs/api/ should NOT be indexed
      const topResults = await workspace.search('Top-level readme');
      expect(topResults.some(r => r.id === 'docs/readme.md')).toBe(false);

      await workspace.destroy();
    });

    it('should not auto-index when no search engine configured', async () => {
      await fs.mkdir(path.join(tempDir, 'docs'), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'docs', 'file.txt'), 'content');

      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        // No bm25 or vectorStore — no search engine
        autoIndexPaths: ['docs'],
      });

      await workspace.init();
      expect(workspace.status).toBe('ready');

      // Search should throw because no search engine
      await expect(workspace.search('content')).rejects.toThrow(SearchNotAvailableError);

      await workspace.destroy();
    });

    it('should auto-index a single file path (not a directory)', async () => {
      await fs.mkdir(path.join(tempDir, 'content'), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'content', 'faq.md'), 'Billing FAQ content');
      await fs.writeFile(path.join(tempDir, 'content', 'guide.md'), 'Setup guide content');

      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
        autoIndexPaths: ['content/faq.md'],
      });

      await workspace.init();

      // The single file should be indexed
      const results = await workspace.search('Billing FAQ');
      expect(results.some(r => r.id === 'content/faq.md')).toBe(true);

      // The other file should NOT be indexed
      const otherResults = await workspace.search('Setup guide');
      expect(otherResults.some(r => r.id === 'content/guide.md')).toBe(false);

      await workspace.destroy();
    });

    it('should auto-index with trailing slash path /docs/', async () => {
      await fs.mkdir(path.join(tempDir, 'docs'), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'docs', 'readme.txt'), 'Welcome to the project');

      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
        autoIndexPaths: ['docs/'],
      });

      await workspace.init();

      const results = await workspace.search('project');
      expect(results.some(r => r.id === 'docs/readme.txt')).toBe(true);

      await workspace.destroy();
    });

    it('should auto-index with unscoped file glob **/*.md', async () => {
      await fs.mkdir(path.join(tempDir, 'docs'), { recursive: true });
      await fs.mkdir(path.join(tempDir, 'content'), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'docs', 'api.md'), 'API reference documentation');
      await fs.writeFile(path.join(tempDir, 'content', 'faq.md'), 'Frequently asked questions');
      await fs.writeFile(path.join(tempDir, 'notes.txt'), 'Internal notes text file');

      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
        autoIndexPaths: ['**/*.md'],
      });

      await workspace.init();

      // .md files anywhere should be indexed
      const apiResults = await workspace.search('API reference');
      expect(apiResults.some(r => r.id === 'docs/api.md')).toBe(true);

      const faqResults = await workspace.search('Frequently asked');
      expect(faqResults.some(r => r.id === 'content/faq.md')).toBe(true);

      // .txt files should NOT be indexed
      const txtResults = await workspace.search('Internal notes');
      expect(txtResults.some(r => r.id === 'notes.txt')).toBe(false);

      await workspace.destroy();
    });

    it('should auto-index with directory-matching glob **/content', async () => {
      await fs.mkdir(path.join(tempDir, 'content'), { recursive: true });
      await fs.mkdir(path.join(tempDir, 'src', 'content'), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'content', 'faq.md'), 'Root FAQ content');
      await fs.writeFile(path.join(tempDir, 'src', 'content', 'api.md'), 'API documentation');

      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
        autoIndexPaths: ['**/content'],
      });

      await workspace.init();

      // Files inside /content should be indexed
      const rootResults = await workspace.search('Root FAQ');
      expect(rootResults.some(r => r.id === 'content/faq.md')).toBe(true);

      // Files inside /src/content should also be indexed
      const nestedResults = await workspace.search('API documentation');
      expect(nestedResults.some(r => r.id === 'src/content/api.md')).toBe(true);

      await workspace.destroy();
    });

    it('should log warning when search engine indexing fails', async () => {
      await fs.mkdir(path.join(tempDir, 'docs'), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'docs', 'readme.txt'), 'Welcome to the project');

      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({
        filesystem,
        bm25: true,
        autoIndexPaths: ['docs'],
      });

      const searchEngine = (workspace as any)._searchEngine;
      vi.spyOn(searchEngine, 'index').mockRejectedValue(new Error('embedder failed'));

      // __setLogger is normally called by Mastra; we call it directly for unit testing
      const mockLogger = {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };
      (workspace as any).__setLogger(mockLogger);

      await workspace.init();

      expect(workspace.status).toBe('ready');
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Failed to index file'),
        expect.objectContaining({ error: expect.any(Error) }),
      );

      vi.restoreAllMocks();
      await workspace.destroy();
    });
  });

  // ===========================================================================
  // getAllFiles (tested indirectly via getInfo with includeFileCount)
  // ===========================================================================
  describe('getInfo with includeFileCount', () => {
    it('should count files when includeFileCount is true', async () => {
      await fs.writeFile(path.join(tempDir, 'a.txt'), 'a');
      await fs.writeFile(path.join(tempDir, 'b.txt'), 'b');
      await fs.mkdir(path.join(tempDir, 'sub'), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'sub', 'c.txt'), 'c');

      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({ filesystem });

      const info = await workspace.getInfo({ includeFileCount: true });

      expect(info.filesystem?.totalFiles).toBe(3);
    });

    it('should not count files when includeFileCount is false or omitted', async () => {
      await fs.writeFile(path.join(tempDir, 'a.txt'), 'a');

      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({ filesystem });

      const info = await workspace.getInfo();
      expect(info.filesystem?.totalFiles).toBeUndefined();

      const info2 = await workspace.getInfo({ includeFileCount: false });
      expect(info2.filesystem?.totalFiles).toBeUndefined();
    });
  });

  // ===========================================================================
  // Workspace with CompositeFilesystem
  // ===========================================================================
  describe('with CompositeFilesystem', () => {
    let tempDirA: string;
    let tempDirB: string;

    beforeEach(async () => {
      tempDirA = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-cfs-a-'));
      tempDirB = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-cfs-b-'));
    });

    afterEach(async () => {
      for (const dir of [tempDirA, tempDirB]) {
        try {
          await fs.rm(dir, { recursive: true, force: true });
        } catch {
          // Ignore
        }
      }
    });

    it('should initialize and reach ready status', async () => {
      const cfs = new CompositeFilesystem({
        mounts: {
          '/local': new LocalFilesystem({ basePath: tempDirA }),
          '/backup': new LocalFilesystem({ basePath: tempDirB }),
        },
      });
      const workspace = new Workspace({ filesystem: cfs });

      await workspace.init();
      expect(workspace.status).toBe('ready');

      await workspace.destroy();
    });

    it('should read and write files through workspace.filesystem', async () => {
      const cfs = new CompositeFilesystem({
        mounts: {
          '/local': new LocalFilesystem({ basePath: tempDirA }),
          '/backup': new LocalFilesystem({ basePath: tempDirB }),
        },
      });
      const workspace = new Workspace({ filesystem: cfs });
      await workspace.init();

      await workspace.filesystem.writeFile('local/doc.txt', 'hello from workspace');
      const content = await workspace.filesystem.readFile('local/doc.txt', { encoding: 'utf-8' });
      expect(content).toBe('hello from workspace');

      // Verify isolation — file shouldn't exist in the other mount
      expect(await workspace.filesystem.exists('backup/doc.txt')).toBe(false);

      await workspace.destroy();
    });

    it('should list mount points at root via workspace.filesystem', async () => {
      const cfs = new CompositeFilesystem({
        mounts: {
          '/local': new LocalFilesystem({ basePath: tempDirA }),
          '/backup': new LocalFilesystem({ basePath: tempDirB }),
        },
      });
      const workspace = new Workspace({ filesystem: cfs });

      const entries = await workspace.filesystem.readdir('/');
      const names = entries.map(e => e.name).sort();
      expect(names).toEqual(['backup', 'local']);
    });

    it('should copy files across mounts through workspace', async () => {
      const cfs = new CompositeFilesystem({
        mounts: {
          '/local': new LocalFilesystem({ basePath: tempDirA }),
          '/backup': new LocalFilesystem({ basePath: tempDirB }),
        },
      });
      const workspace = new Workspace({ filesystem: cfs });
      await workspace.init();

      await workspace.filesystem.writeFile('local/important.txt', 'critical data');
      await workspace.filesystem.copyFile('/local/important.txt', '/backup/important.txt');

      const backupContent = await workspace.filesystem.readFile('backup/important.txt', { encoding: 'utf-8' });
      expect(backupContent).toBe('critical data');

      // Source still exists
      expect(await workspace.filesystem.exists('local/important.txt')).toBe(true);

      await workspace.destroy();
    });

    it('should support search with auto-indexing across mounts', async () => {
      // Pre-create files in both mount dirs
      await fs.mkdir(path.join(tempDirA, 'docs'), { recursive: true });
      await fs.writeFile(path.join(tempDirA, 'docs', 'api.txt'), 'REST API reference');
      await fs.writeFile(path.join(tempDirB, 'notes.txt'), 'Meeting notes about deployment');

      const cfs = new CompositeFilesystem({
        mounts: {
          '/local': new LocalFilesystem({ basePath: tempDirA }),
          '/backup': new LocalFilesystem({ basePath: tempDirB }),
        },
      });
      const workspace = new Workspace({
        filesystem: cfs,
        bm25: true,
        autoIndexPaths: ['/local/docs', '/backup'],
      });

      await workspace.init();

      const apiResults = await workspace.search('REST API');
      expect(apiResults.some(r => r.id === '/local/docs/api.txt')).toBe(true);

      const noteResults = await workspace.search('deployment');
      expect(noteResults.some(r => r.id === '/backup/notes.txt')).toBe(true);

      await workspace.destroy();
    });

    it('should support search across mounts WITH skills configured', async () => {
      await createDocsFixtures(tempDirA);
      await createSkillFixtures(tempDirA);
      await fs.writeFile(path.join(tempDirB, 'notes.txt'), 'Notes about Paris travel planning');

      const cfs = new CompositeFilesystem({
        mounts: {
          '/data': new LocalFilesystem({ basePath: tempDirA }),
          '/extra': new LocalFilesystem({ basePath: tempDirB }),
        },
      });
      const workspace = new Workspace({
        filesystem: cfs,
        bm25: true,
        autoIndexPaths: ['/data/docs', '/extra'],
        skills: ['/data/skills'],
      });

      await workspace.init();

      const londonResults = await workspace.search('London');
      expect(londonResults.length).toBeGreaterThan(0);

      const parisResults = await workspace.search('Paris travel');
      expect(parisResults.length).toBeGreaterThan(0);

      await workspace.destroy();
    });

    it('should support search with glob across mounts and skills', async () => {
      await createDocsFixtures(tempDirA);
      await createSkillFixtures(tempDirA);
      await fs.writeFile(path.join(tempDirB, 'notes.md'), 'Notes about Paris travel planning');
      await fs.writeFile(path.join(tempDirB, 'todo.txt'), 'Todo list for trip');

      const cfs = new CompositeFilesystem({
        mounts: {
          '/data': new LocalFilesystem({ basePath: tempDirA }),
          '/extra': new LocalFilesystem({ basePath: tempDirB }),
        },
      });
      const workspace = new Workspace({
        filesystem: cfs,
        bm25: true,
        autoIndexPaths: ['/data/docs/**/*.md', '/extra/**/*.md'],
        skills: ['/data/skills'],
      });

      await workspace.init();

      const londonResults = await workspace.search('London');
      expect(londonResults.length).toBeGreaterThan(0);

      const parisResults = await workspace.search('Paris travel');
      expect(parisResults.length).toBeGreaterThan(0);

      await workspace.destroy();
    });

    it('should return composite instructions in path context', async () => {
      const cfs = new CompositeFilesystem({
        mounts: {
          '/local': new LocalFilesystem({ basePath: tempDirA }),
          '/backup': new LocalFilesystem({ basePath: tempDirB }),
        },
      });
      const workspace = new Workspace({ filesystem: cfs });
      const context = workspace.getPathContext();

      expect(context.instructions).toContain('/local');
      expect(context.instructions).toContain('/backup');
      expect(context.instructions).toContain('(read-write)');
    });

    it('should count files across mounts via getInfo', async () => {
      await fs.writeFile(path.join(tempDirA, 'a.txt'), 'a');
      await fs.writeFile(path.join(tempDirA, 'b.txt'), 'b');
      await fs.writeFile(path.join(tempDirB, 'c.txt'), 'c');

      const cfs = new CompositeFilesystem({
        mounts: {
          '/local': new LocalFilesystem({ basePath: tempDirA }),
          '/backup': new LocalFilesystem({ basePath: tempDirB }),
        },
      });
      const workspace = new Workspace({ filesystem: cfs });
      await workspace.init();

      const info = await workspace.getInfo({ includeFileCount: true });
      expect(info.filesystem?.totalFiles).toBe(3);

      await workspace.destroy();
    });

    it('should move files across mounts through workspace', async () => {
      const cfs = new CompositeFilesystem({
        mounts: {
          '/local': new LocalFilesystem({ basePath: tempDirA }),
          '/backup': new LocalFilesystem({ basePath: tempDirB }),
        },
      });
      const workspace = new Workspace({ filesystem: cfs });
      await workspace.init();

      await workspace.filesystem.writeFile('local/moveme.txt', 'moving data');
      await workspace.filesystem.moveFile('/local/moveme.txt', '/backup/moveme.txt');

      // Source should be gone
      expect(await workspace.filesystem.exists('local/moveme.txt')).toBe(false);
      // Dest should have the content
      const content = await workspace.filesystem.readFile('backup/moveme.txt', { encoding: 'utf-8' });
      expect(content).toBe('moving data');

      await workspace.destroy();
    });

    it('should enforce read-only mount through workspace', async () => {
      const tempDirRo = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-cfs-ro-'));
      try {
        await fs.writeFile(path.join(tempDirRo, 'protected.txt'), 'do not modify');

        const cfs = new CompositeFilesystem({
          mounts: {
            '/ro': new LocalFilesystem({ basePath: tempDirRo, readOnly: true }),
            '/rw': new LocalFilesystem({ basePath: tempDirA }),
          },
        });
        const workspace = new Workspace({ filesystem: cfs });
        await workspace.init();

        // Reads work
        const content = await workspace.filesystem.readFile('ro/protected.txt', { encoding: 'utf-8' });
        expect(content).toBe('do not modify');

        // Writes fail
        await expect(workspace.filesystem.writeFile('ro/new.txt', 'fail')).rejects.toThrow();

        // Can still write to the read-write mount
        await workspace.filesystem.writeFile('rw/ok.txt', 'success');
        expect(await workspace.filesystem.readFile('rw/ok.txt', { encoding: 'utf-8' })).toBe('success');

        await workspace.destroy();
      } finally {
        await fs.rm(tempDirRo, { recursive: true, force: true });
      }
    });

    it('should work with both composite filesystem and sandbox', async () => {
      const cfs = new CompositeFilesystem({
        mounts: {
          '/local': new LocalFilesystem({ basePath: tempDirA }),
        },
      });
      const sandbox = new LocalSandbox({ workingDirectory: tempDirA, env: process.env });
      const workspace = new Workspace({ filesystem: cfs, sandbox });

      await workspace.init();
      expect(workspace.status).toBe('ready');
      expect(workspace.filesystem).toBe(cfs);
      expect(workspace.sandbox).toBe(sandbox);

      // Filesystem works
      await workspace.filesystem.writeFile('local/test.txt', 'via composite');
      expect(await workspace.filesystem.readFile('local/test.txt', { encoding: 'utf-8' })).toBe('via composite');

      // Sandbox works — the file written via composite is on disk in tempDirA
      const result = await workspace.sandbox.executeCommand('cat', ['test.txt']);
      expect(result.success).toBe(true);
      expect(result.stdout.trim()).toBe('via composite');

      await workspace.destroy();
    });

    it('should report composite provider in getInfo', async () => {
      const cfs = new CompositeFilesystem({
        mounts: {
          '/local': new LocalFilesystem({ basePath: tempDirA }),
        },
      });
      const workspace = new Workspace({ filesystem: cfs });

      const info = await workspace.getInfo();
      expect(info.filesystem?.provider).toBe('composite');
    });

    it('should handle nested directory operations across mounts', async () => {
      const cfs = new CompositeFilesystem({
        mounts: {
          '/src': new LocalFilesystem({ basePath: tempDirA }),
          '/dest': new LocalFilesystem({ basePath: tempDirB }),
        },
      });
      const workspace = new Workspace({ filesystem: cfs });
      await workspace.init();

      // Create nested structure in source
      await workspace.filesystem.writeFile('src/project/config.json', '{"key":"value"}');
      await workspace.filesystem.writeFile('src/project/lib/utils.ts', 'export const x = 1;');

      // Pre-create empty files at dest to ensure parent directories exist
      // (cross-mount copyFile doesn't auto-create parent dirs, writeFile does)
      await workspace.filesystem.writeFile('dest/project/config.json', '');
      await workspace.filesystem.copyFile('/src/project/config.json', '/dest/project/config.json');
      await workspace.filesystem.writeFile('dest/project/lib/utils.ts', '');
      await workspace.filesystem.copyFile('/src/project/lib/utils.ts', '/dest/project/lib/utils.ts');

      // Verify the nested structure was created correctly
      const config = await workspace.filesystem.readFile('dest/project/config.json', { encoding: 'utf-8' });
      expect(config).toBe('{"key":"value"}');

      const utils = await workspace.filesystem.readFile('dest/project/lib/utils.ts', { encoding: 'utf-8' });
      expect(utils).toBe('export const x = 1;');

      // Verify source is untouched
      expect(await workspace.filesystem.exists('src/project/config.json')).toBe(true);
      expect(await workspace.filesystem.exists('src/project/lib/utils.ts')).toBe(true);

      await workspace.destroy();
    });
  });

  // ===========================================================================
  // Workspace mounts config (auto-creates CompositeFilesystem)
  // ===========================================================================
  describe('mounts config', () => {
    let tempDirA: string;
    let tempDirB: string;

    beforeEach(async () => {
      tempDirA = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-mounts-a-'));
      tempDirB = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-mounts-b-'));
    });

    afterEach(async () => {
      for (const dir of [tempDirA, tempDirB]) {
        try {
          await fs.rm(dir, { recursive: true, force: true });
        } catch {
          // Ignore
        }
      }
    });

    it('should auto-create CompositeFilesystem from mounts config', async () => {
      const workspace = new Workspace({
        mounts: {
          '/a': new LocalFilesystem({ basePath: tempDirA }),
          '/b': new LocalFilesystem({ basePath: tempDirB }),
        },
      });
      await workspace.init();

      expect(workspace.filesystem).toBeInstanceOf(CompositeFilesystem);

      expect(workspace.filesystem.mountPaths.sort()).toEqual(['/a', '/b']);

      // Verify operations work through the auto-created composite
      await workspace.filesystem.writeFile('a/test.txt', 'from mount a');
      expect(await workspace.filesystem.readFile('a/test.txt', { encoding: 'utf-8' })).toBe('from mount a');
      expect(await workspace.filesystem.exists('b/test.txt')).toBe(false);

      await workspace.destroy();
    });

    it('should throw when both filesystem and mounts are provided', async () => {
      expect(
        () =>
          new Workspace({
            filesystem: new LocalFilesystem({ basePath: tempDirA }),
            mounts: {
              '/b': new LocalFilesystem({ basePath: tempDirB }),
            },
          }),
      ).toThrow('Cannot use both "filesystem" and "mounts"');
    });

    it('should warn when a mount uses LocalFilesystem with contained: false', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        new Workspace({
          mounts: {
            '/a': new LocalFilesystem({ basePath: tempDirA }),
            '/b': new LocalFilesystem({ basePath: tempDirB, contained: false }),
          },
        });
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('contained: false'));
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('incompatible with mounts'));
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('should include mount path in warning for contained: false mount', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        new Workspace({
          mounts: {
            '/data': new LocalFilesystem({ basePath: tempDirA, contained: false }),
          },
        });
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('mount "/data"'));
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('should not warn for contained: true LocalFilesystem in mounts', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const workspace = new Workspace({
          mounts: {
            '/a': new LocalFilesystem({ basePath: tempDirA }),
            '/b': new LocalFilesystem({ basePath: tempDirB, contained: true }),
          },
        });
        expect(workspace.filesystem).toBeInstanceOf(CompositeFilesystem);
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  // ===========================================================================
  // Dynamic Filesystem (resolver function)
  // ===========================================================================
  describe('dynamic filesystem', () => {
    it('should accept a filesystem resolver function', () => {
      const resolver = ({ requestContext }: { requestContext: RequestContext }) => {
        const role = requestContext.get('role') as string;
        return new LocalFilesystem({ basePath: tempDir + '/' + role });
      };
      const workspace = new Workspace({ filesystem: resolver });

      expect(workspace.hasFilesystemConfig()).toBe(true);
      // Static getter returns undefined when using resolver
      expect(workspace.filesystem).toBeUndefined();
    });

    it('should resolve different filesystems based on requestContext', async () => {
      const dirA = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-dyn-a-'));
      const dirB = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-dyn-b-'));
      try {
        await fs.writeFile(path.join(dirA, 'file.txt'), 'from A');
        await fs.writeFile(path.join(dirB, 'file.txt'), 'from B');

        const resolver = ({ requestContext }: { requestContext: RequestContext }) => {
          const role = requestContext.get('role') as string;
          return role === 'admin' ? new LocalFilesystem({ basePath: dirA }) : new LocalFilesystem({ basePath: dirB });
        };
        const workspace = new Workspace({ filesystem: resolver });

        const adminCtx = new RequestContext([['role', 'admin']]);
        const userCtx = new RequestContext([['role', 'user']]);

        const adminFs = await workspace.resolveFilesystem({ requestContext: adminCtx });
        const userFs = await workspace.resolveFilesystem({ requestContext: userCtx });

        const adminContent = await adminFs!.readFile('file.txt', { encoding: 'utf-8' });
        const userContent = await userFs!.readFile('file.txt', { encoding: 'utf-8' });

        expect(adminContent).toBe('from A');
        expect(userContent).toBe('from B');
      } finally {
        await fs.rm(dirA, { recursive: true, force: true });
        await fs.rm(dirB, { recursive: true, force: true });
      }
    });

    it('should support async resolver functions', async () => {
      const resolver = async ({ requestContext: _requestContext }: { requestContext: RequestContext }) => {
        // Simulate async work (e.g., looking up config)
        await new Promise(resolve => setTimeout(resolve, 1));
        return new LocalFilesystem({ basePath: tempDir });
      };
      const workspace = new Workspace({ filesystem: resolver });

      const ctx = new RequestContext();
      const resolved = await workspace.resolveFilesystem({ requestContext: ctx });

      expect(resolved).toBeDefined();
      expect(resolved!.provider).toBe('local');
    });

    it('retries the filesystem resolver after a failure in the same request', async () => {
      const fsInstance = new LocalFilesystem({ basePath: tempDir });
      const resolver = vi.fn().mockRejectedValueOnce(new Error('temporary outage')).mockResolvedValue(fsInstance);
      const workspace = new Workspace({ filesystem: resolver });
      const ctx = new RequestContext();

      await expect(workspace.resolveFilesystem({ requestContext: ctx })).rejects.toThrow('temporary outage');
      await expect(workspace.resolveFilesystem({ requestContext: ctx })).resolves.toBe(fsInstance);
      // Successful results are still memoized per request.
      await workspace.resolveFilesystem({ requestContext: ctx });
      expect(resolver).toHaveBeenCalledTimes(2);
    });

    it('should fall back to static filesystem in resolveFilesystem', async () => {
      const staticFs = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({ filesystem: staticFs });

      const ctx = new RequestContext();
      const resolved = await workspace.resolveFilesystem({ requestContext: ctx });

      expect(resolved).toBe(staticFs);
    });

    it('should throw when using both filesystem resolver and mounts', () => {
      const resolver = () => new LocalFilesystem({ basePath: tempDir });
      expect(
        () =>
          new Workspace({
            filesystem: resolver,
            mounts: {
              '/a': new LocalFilesystem({ basePath: tempDir }),
            },
          }),
      ).toThrow('Cannot use both "filesystem" and "mounts"');
    });

    it('should throw when a class constructor is passed instead of an instance or resolver', () => {
      expect(
        () =>
          new Workspace({
            filesystem: LocalFilesystem as any,
          }),
      ).toThrow('class constructor');
    });

    it('should not throw NO_PROVIDERS when only filesystem resolver is provided', () => {
      const resolver = () => new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({ filesystem: resolver });

      expect(workspace.hasFilesystemConfig()).toBe(true);
      expect(workspace.status).toBe('pending');
    });

    it('should return undefined from resolveFilesystem when no filesystem configured', async () => {
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({ sandbox });

      const ctx = new RequestContext();
      const resolved = await workspace.resolveFilesystem({ requestContext: ctx });

      expect(resolved).toBeUndefined();
    });

    it('should not propagate logger when using resolver', () => {
      const resolver = () => new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({ filesystem: resolver });

      const mockLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any;
      // Should not throw — no static filesystem instance to set logger on
      expect(() => workspace.__setLogger(mockLogger)).not.toThrow();
    });

    it('should resolve filesystem instructions asynchronously from requestContext', async () => {
      const dirA = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-fs-instructions-a-'));
      const dirB = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-fs-instructions-b-'));
      try {
        const workspace = new Workspace({
          filesystem: ({ requestContext }) => {
            return requestContext.get('role') === 'admin'
              ? new LocalFilesystem({ basePath: dirA })
              : new LocalFilesystem({ basePath: dirB });
          },
        });

        const adminInstructions = await workspace.getInstructionsAsync({
          requestContext: new RequestContext([['role', 'admin']]),
        });
        const userInstructions = await workspace.getInstructionsAsync({
          requestContext: new RequestContext([['role', 'user']]),
        });

        expect(adminInstructions).toContain(dirA);
        expect(userInstructions).toContain(dirB);
      } finally {
        await fs.rm(dirA, { recursive: true, force: true });
        await fs.rm(dirB, { recursive: true, force: true });
      }
    });
  });

  // ===========================================================================
  // Dynamic Sandbox (resolver function)
  // ===========================================================================
  describe('dynamic sandbox', () => {
    it('should accept a sandbox resolver function', () => {
      const resolver = ({ requestContext }: { requestContext: RequestContext }) => {
        const role = requestContext.get('role') as string;
        return new LocalSandbox({ workingDirectory: tempDir + '/' + role });
      };
      const workspace = new Workspace({ sandbox: resolver });

      expect(workspace.hasSandboxConfig()).toBe(true);
      // Static getter returns undefined when using resolver
      expect(workspace.sandbox).toBeUndefined();
    });

    it('should resolve different sandboxes based on requestContext', async () => {
      const dirA = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-sb-dyn-a-'));
      const dirB = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-sb-dyn-b-'));
      try {
        const resolver = ({ requestContext }: { requestContext: RequestContext }) => {
          const role = requestContext.get('role') as string;
          return role === 'admin'
            ? new LocalSandbox({ workingDirectory: dirA })
            : new LocalSandbox({ workingDirectory: dirB });
        };
        const workspace = new Workspace({ sandbox: resolver });

        const adminCtx = new RequestContext([['role', 'admin']]);
        const userCtx = new RequestContext([['role', 'user']]);

        const adminSb = await workspace.resolveSandbox({ requestContext: adminCtx });
        const userSb = await workspace.resolveSandbox({ requestContext: userCtx });

        expect((adminSb as LocalSandbox).workingDirectory).toBe(dirA);
        expect((userSb as LocalSandbox).workingDirectory).toBe(dirB);
      } finally {
        await fs.rm(dirA, { recursive: true, force: true });
        await fs.rm(dirB, { recursive: true, force: true });
      }
    });

    it('should support async resolver functions', async () => {
      const resolver = async ({ requestContext: _requestContext }: { requestContext: RequestContext }) => {
        // Simulate async work (e.g., looking up config)
        await new Promise(resolve => setTimeout(resolve, 1));
        return new LocalSandbox({ workingDirectory: tempDir });
      };
      const workspace = new Workspace({ sandbox: resolver });

      const ctx = new RequestContext();
      const resolved = await workspace.resolveSandbox({ requestContext: ctx });

      expect(resolved).toBeDefined();
      expect(resolved!.provider).toBe('local');
    });

    it('should fall back to static sandbox in resolveSandbox', async () => {
      const staticSandbox = new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({ sandbox: staticSandbox });

      const ctx = new RequestContext();
      const resolved = await workspace.resolveSandbox({ requestContext: ctx });

      expect(resolved).toBe(staticSandbox);
    });

    it('should throw when using both sandbox resolver and mounts', () => {
      const resolver = () => new LocalSandbox({ workingDirectory: tempDir });
      expect(
        () =>
          new Workspace({
            sandbox: resolver,
            mounts: {
              '/a': new LocalFilesystem({ basePath: tempDir }),
            },
          }),
      ).toThrow('Cannot use "mounts" with a dynamic sandbox resolver');
    });

    it('should warn and disable LSP when combined with a sandbox resolver', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const workspace = new Workspace({
          sandbox: () => new LocalSandbox({ workingDirectory: tempDir }),
          lsp: true,
        });

        expect(workspace.lsp).toBeUndefined();
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('incompatible with a dynamic sandbox resolver'));
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('should not throw NO_PROVIDERS when only sandbox resolver is provided', () => {
      const resolver = () => new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({ sandbox: resolver });

      expect(workspace.hasSandboxConfig()).toBe(true);
      expect(workspace.status).toBe('pending');
    });

    it('should return undefined from resolveSandbox when no sandbox configured', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({ filesystem });

      const ctx = new RequestContext();
      const resolved = await workspace.resolveSandbox({ requestContext: ctx });

      expect(resolved).toBeUndefined();
    });

    it('should not propagate logger when using resolver', () => {
      const resolver = () => new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({ sandbox: resolver });

      const mockLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any;
      // Should not throw — no static sandbox instance to set logger on
      expect(() => workspace.__setLogger(mockLogger)).not.toThrow();
    });

    it('should skip sandbox lifecycle (start/destroy) when using resolver', async () => {
      let resolverCalls = 0;
      const resolver = () => {
        resolverCalls++;
        return new LocalSandbox({ workingDirectory: tempDir });
      };
      const workspace = new Workspace({ sandbox: resolver });

      await workspace.init();
      expect(workspace.status).toBe('ready');
      await workspace.destroy();
      expect(workspace.status).toBe('destroyed');

      // Resolver is only called when a tool runs, not by lifecycle.
      expect(resolverCalls).toBe(0);
    });

    it('should not call the sandbox resolver to build instructions by default', async () => {
      // Default 'placeholder' — building the prompt must not provision a sandbox.
      let resolverCalls = 0;
      const workspace = new Workspace({
        sandbox: () => {
          resolverCalls++;
          return new LocalSandbox({ workingDirectory: tempDir });
        },
      });

      const instructions = await workspace.getInstructionsAsync({ requestContext: new RequestContext() });

      expect(resolverCalls).toBe(0);
      expect(instructions).toContain('Dynamic sandbox configured');
    });

    it('should resolve concrete sandbox instructions when dynamicSandbox is "resolve"', async () => {
      const workspace = new Workspace({
        sandbox: ({ requestContext }) => {
          const role = requestContext.get('role') as string;
          return new LocalSandbox({ workingDirectory: path.join(tempDir, role) });
        },
        instructions: { dynamicSandbox: 'resolve' },
      });

      const adminInstructions = await workspace.getInstructionsAsync({
        requestContext: new RequestContext([['role', 'admin']]),
      });
      const userInstructions = await workspace.getInstructionsAsync({
        requestContext: new RequestContext([['role', 'user']]),
      });

      expect(adminInstructions).toContain(path.join(tempDir, 'admin'));
      expect(userInstructions).toContain(path.join(tempDir, 'user'));
    });

    it('should use a custom dynamicSandbox instructions function without resolving', async () => {
      let resolverCalls = 0;
      const workspace = new Workspace({
        sandbox: () => {
          resolverCalls++;
          return new LocalSandbox({ workingDirectory: tempDir });
        },
        instructions: {
          dynamicSandbox: ({ requestContext }) => `Sandbox for tenant ${requestContext.get('tenant')}`,
        },
      });

      const instructions = await workspace.getInstructionsAsync({
        requestContext: new RequestContext([['tenant', 'acme']]),
      });

      expect(resolverCalls).toBe(0);
      expect(instructions).toContain('Sandbox for tenant acme');
    });

    it('should forward the synthesized requestContext to provider instruction hooks', async () => {
      // When the caller omits opts.requestContext, getInstructionsAsync synthesizes one
      // to invoke resolvers — and must pass that same context to the provider's own
      // getInstructions hook so per-request customization stays consistent.
      let seenContext: RequestContext | undefined;
      const workspace = new Workspace({
        sandbox: () =>
          new LocalSandbox({
            workingDirectory: tempDir,
            instructions: ({ requestContext }) => {
              seenContext = requestContext;
              return 'sandbox instructions';
            },
          }),
        instructions: { dynamicSandbox: 'resolve' },
      });

      await workspace.getInstructionsAsync();

      expect(seenContext).toBeInstanceOf(RequestContext);
    });

    it('should memoize resolved sandboxes by sandboxCacheKey across RequestContext instances', async () => {
      let resolverCalls = 0;
      const workspace = new Workspace({
        sandbox: () => {
          resolverCalls++;
          return new LocalSandbox({ workingDirectory: tempDir });
        },
        sandboxCacheKey: ({ requestContext }) => requestContext.get('thread-id') as string | undefined,
      });

      // Two distinct RequestContext objects, same logical thread id → one sandbox.
      const first = await workspace.resolveSandbox({ requestContext: new RequestContext([['thread-id', 't1']]) });
      const second = await workspace.resolveSandbox({ requestContext: new RequestContext([['thread-id', 't1']]) });
      // A different thread id resolves its own sandbox.
      const other = await workspace.resolveSandbox({ requestContext: new RequestContext([['thread-id', 't2']]) });

      expect(resolverCalls).toBe(2);
      expect(first).toBe(second);
      expect(other).not.toBe(first);
    });

    it('should retry sandbox resolver after a failure for the same RequestContext', async () => {
      let resolverCalls = 0;
      const workspace = new Workspace({
        sandbox: () => {
          resolverCalls++;
          if (resolverCalls === 1) {
            throw new Error('temporary sandbox failure');
          }
          return new LocalSandbox({ workingDirectory: tempDir });
        },
      });
      const requestContext = new RequestContext();

      await expect(workspace.resolveSandbox({ requestContext })).rejects.toThrow('temporary sandbox failure');
      const resolved = await workspace.resolveSandbox({ requestContext });

      expect(resolverCalls).toBe(2);
      expect(resolved).toBeDefined();
      expect(resolved!.provider).toBe('local');
    });

    it('should retry sandbox resolver after a failure for the same sandboxCacheKey', async () => {
      let resolverCalls = 0;
      const workspace = new Workspace({
        sandbox: () => {
          resolverCalls++;
          if (resolverCalls === 1) {
            return Promise.reject(new Error('temporary keyed sandbox failure'));
          }
          return new LocalSandbox({ workingDirectory: tempDir });
        },
        sandboxCacheKey: ({ requestContext }) => requestContext.get('thread-id') as string | undefined,
      });

      await expect(
        workspace.resolveSandbox({ requestContext: new RequestContext([['thread-id', 't1']]) }),
      ).rejects.toThrow('temporary keyed sandbox failure');
      const resolved = await workspace.resolveSandbox({
        requestContext: new RequestContext([['thread-id', 't1']]),
      });

      expect(resolverCalls).toBe(2);
      expect(resolved).toBeDefined();
      expect(resolved!.provider).toBe('local');
    });

    it('should clear cached sandboxes by sandboxCacheKey', async () => {
      let resolverCalls = 0;
      const workspace = new Workspace({
        sandbox: () => {
          resolverCalls++;
          return new LocalSandbox({ workingDirectory: tempDir });
        },
        sandboxCacheKey: ({ requestContext }) => requestContext.get('thread-id') as string | undefined,
      });

      const t1 = new RequestContext([['thread-id', 't1']]);
      const t2 = new RequestContext([['thread-id', 't2']]);

      const first = await workspace.resolveSandbox({ requestContext: t1 });
      const other = await workspace.resolveSandbox({ requestContext: t2 });

      workspace.clearSandboxCache('t1');

      const afterClear = await workspace.resolveSandbox({ requestContext: new RequestContext([['thread-id', 't1']]) });
      const otherStillCached = await workspace.resolveSandbox({
        requestContext: new RequestContext([['thread-id', 't2']]),
      });

      expect(resolverCalls).toBe(3);
      expect(afterClear).not.toBe(first);
      expect(otherStillCached).toBe(other);
    });

    it('should clear all cached sandboxes on destroy without destroying resolver-owned sandboxes', async () => {
      let resolverCalls = 0;
      const destroy = vi.fn();
      const workspace = new Workspace({
        sandbox: () => {
          resolverCalls++;
          return {
            id: `sandbox-${resolverCalls}`,
            name: `Sandbox ${resolverCalls}`,
            provider: 'test',
            status: 'running',
            destroy,
          } as any;
        },
        sandboxCacheKey: ({ requestContext }) => requestContext.get('thread-id') as string | undefined,
      });

      const requestContext = new RequestContext([['thread-id', 't1']]);
      const first = await workspace.resolveSandbox({ requestContext });

      await workspace.destroy();

      const second = await workspace.resolveSandbox({ requestContext: new RequestContext([['thread-id', 't1']]) });

      expect(resolverCalls).toBe(2);
      expect(second).not.toBe(first);
      expect(destroy).not.toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // Lifecycle error handling
  // ===========================================================================
  describe('lifecycle error handling', () => {
    it('should set status to error when init fails', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const sandbox = {
        provider: 'broken',
        status: 'pending',
        start: vi.fn().mockRejectedValue(new Error('Sandbox start failed')),
        destroy: vi.fn(),
        getInfo: vi.fn(),
      } as any;
      const workspace = new Workspace({ filesystem, sandbox });

      await expect(workspace.init()).rejects.toThrow('Sandbox start failed');
      expect(workspace.status).toBe('error');
    });

    it('should set status to error when destroy fails', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const sandbox = {
        provider: 'broken',
        status: 'pending',
        start: vi.fn(),
        destroy: vi.fn().mockRejectedValue(new Error('Sandbox destroy failed')),
        getInfo: vi.fn(),
      } as any;
      const workspace = new Workspace({ filesystem, sandbox });

      await workspace.init();
      await expect(workspace.destroy()).rejects.toThrow('Sandbox destroy failed');
      expect(workspace.status).toBe('error');
    });
  });

  // ===========================================================================
  // LSP Initialization
  // ===========================================================================
  describe('LSP initialization', () => {
    it('keeps the LSP manager usable after stop()', async () => {
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({ sandbox, lsp: true });
      const before = workspace.lsp;
      expect(before).toBeInstanceOf(LSPManager);

      await workspace.stop();

      // shutdownAll() drains and resets the manager, so the same instance
      // spawns clients again on the next diagnostics request.
      expect(workspace.lsp).toBe(before);
    });

    it('does not create LSPManager when lsp is not configured', async () => {
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({ sandbox });

      expect(workspace.lsp).toBeUndefined();
    });

    it('does not create LSPManager when sandbox has no process manager', async () => {
      const sandbox = {
        provider: 'mock',
        status: 'running' as const,
        start: vi.fn(),
        destroy: vi.fn(),
        getInfo: vi.fn(),
      } as any;
      const workspace = new Workspace({ sandbox, lsp: true });

      expect(workspace.lsp).toBeUndefined();
    });

    it('does not create LSPManager when no sandbox is provided', async () => {
      const filesystem = new LocalFilesystem({ basePath: tempDir });
      const workspace = new Workspace({ filesystem, lsp: true });

      expect(workspace.lsp).toBeUndefined();
    });

    it('uses explicit root from LSPConfig', async () => {
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({ sandbox, lsp: { root: '/explicit/root' } });

      expect(workspace.lsp).toBeInstanceOf(LSPManager);
      expect(workspace.lsp!.root).toBe('/explicit/root');
    });

    it('resolves root via findProjectRoot when no explicit root', async () => {
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({ sandbox, lsp: true });

      // findProjectRoot(process.cwd()) finds the repo root (has package.json, tsconfig.json)
      // The resolved root should be an absolute path that contains a project marker
      expect(workspace.lsp).toBeInstanceOf(LSPManager);
      const root = workspace.lsp!.root;
      expect(path.isAbsolute(root)).toBe(true);
      // Verify it found a real project root (not just cwd fallback) by checking for markers
      const hasMarker =
        existsSync(path.join(root, 'package.json')) ||
        existsSync(path.join(root, 'tsconfig.json')) ||
        existsSync(path.join(root, 'go.mod'));
      expect(hasMarker).toBe(true);
    });

    it('passes LSPConfig root through to LSPManager', async () => {
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({
        sandbox,
        lsp: { root: tempDir, disableServers: ['eslint'], diagnosticTimeout: 5000, initTimeout: 3000 },
      });

      expect(workspace.lsp).toBeInstanceOf(LSPManager);
      // root is the only publicly exposed LSPConfig property on LSPManager;
      // disableServers, diagnosticTimeout, and initTimeout are verified in manager.test.ts
      expect(workspace.lsp!.root).toBe(tempDir);
    });

    it('treats lsp:true as empty LSPConfig', async () => {
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const ws1 = new Workspace({ sandbox, lsp: true });
      const ws2 = new Workspace({ sandbox, lsp: {} });

      expect(ws1.lsp).toBeInstanceOf(LSPManager);
      expect(ws2.lsp).toBeInstanceOf(LSPManager);
      expect(ws1.lsp!.root).toBe(ws2.lsp!.root);
    });

    it('shuts down LSP on destroy', async () => {
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({ sandbox, lsp: true });
      const lsp = workspace.lsp!;
      const shutdownSpy = vi.spyOn(lsp, 'shutdownAll').mockResolvedValue(undefined);

      await workspace.init();
      await workspace.destroy();

      expect(shutdownSpy).toHaveBeenCalled();
      expect(workspace.lsp).toBeUndefined();
    });

    it('does not fail destroy when LSP shutdown throws', async () => {
      const sandbox = new LocalSandbox({ workingDirectory: tempDir });
      const workspace = new Workspace({ sandbox, lsp: true });
      vi.spyOn(workspace.lsp!, 'shutdownAll').mockRejectedValue(new Error('LSP shutdown failed'));

      await workspace.init();
      await workspace.destroy();
      expect(workspace.lsp).toBeUndefined();
    });
  });
});
