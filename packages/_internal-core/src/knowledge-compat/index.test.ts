import { describe, expect, it } from 'vitest';
import {
  KNOWLEDGE_PAGES_SCHEMA_VERSION,
  KNOWLEDGE_PAGES_TABLE_NAMES,
  KNOWLEDGE_RESETTABLE_TABLE_NAMES,
  compareKnowledgeItemLinkEnds,
  compareKnowledgeSearchHits,
  createKnowledgePagesCoreLoader,
  inspectKnowledgePagesSchema,
  knowledgeSearchWords,
  legacyKnowledgeTablesToDrop,
} from './index';

describe('schema 4 inspection', () => {
  it('is uninitialized on an empty store', () => {
    expect(inspectKnowledgePagesSchema({ tableNames: [] }).status).toBe('uninitialized');
  });

  it('is compatible once the state row says 4', () => {
    expect(inspectKnowledgePagesSchema({ tableNames: [...KNOWLEDGE_PAGES_TABLE_NAMES], schemaVersion: 4 })).toEqual({
      status: 'compatible',
      schemaVersion: KNOWLEDGE_PAGES_SCHEMA_VERSION,
    });
  });

  it('needs a reset when schema-2 tables are present, even next to schema-4 ones', () => {
    const inspection = inspectKnowledgePagesSchema({
      tableNames: ['mastra_knowledge_nodes', 'mastra_knowledge_records', 'mastra_knowledge_mentions'],
      schemaVersion: 2,
    });
    expect(inspection.status).toBe('incompatible-reset-required');
    expect(inspectKnowledgePagesSchema({ tableNames: ['mastra_knowledge_cursors'] }).status).toBe(
      'incompatible-reset-required',
    );
  });

  it('needs a reset for shared-name tables without a version row, or another version', () => {
    expect(inspectKnowledgePagesSchema({ tableNames: ['mastra_knowledge_mentions'] }).status).toBe(
      'incompatible-reset-required',
    );
    expect(inspectKnowledgePagesSchema({ tableNames: [...KNOWLEDGE_PAGES_TABLE_NAMES], schemaVersion: 3 }).status).toBe(
      'incompatible-reset-required',
    );
  });

  it('resets only Knowledge tables, covering every schema', () => {
    expect(KNOWLEDGE_RESETTABLE_TABLE_NAMES.every(name => name.startsWith('mastra_knowledge_'))).toBe(true);
    expect(KNOWLEDGE_RESETTABLE_TABLE_NAMES).toEqual(
      expect.arrayContaining([...KNOWLEDGE_PAGES_TABLE_NAMES, 'mastra_knowledge_nodes', 'mastra_knowledge_cursors']),
    );
    expect(new Set(KNOWLEDGE_RESETTABLE_TABLE_NAMES).size).toBe(KNOWLEDGE_RESETTABLE_TABLE_NAMES.length);
  });
});

describe('old Knowledge tables dropped on init', () => {
  const published = [
    'mastra_knowledge_nodes',
    'mastra_knowledge_records',
    'mastra_knowledge_mentions',
    'mastra_knowledge_activity',
    'mastra_knowledge_semantic_outbox',
    'mastra_knowledge_access_state',
    'mastra_knowledge_cursors',
  ];

  it('drops a whole published layout, including the names schema 4 reuses', () => {
    const drop = legacyKnowledgeTablesToDrop({ tableNames: [...published, 'mastra_threads'], schemaVersion: 2 });
    expect(new Set(drop)).toEqual(new Set(published));
    expect(drop.indexOf('mastra_knowledge_records')).toBeLessThan(drop.indexOf('mastra_knowledge_nodes'));
  });

  it('on a schema-4 store drops only what an older process recreated, never schema-4 tables', () => {
    const drop = legacyKnowledgeTablesToDrop({
      tableNames: [
        ...KNOWLEDGE_PAGES_TABLE_NAMES,
        'mastra_knowledge_nodes',
        'mastra_knowledge_records',
        'mastra_knowledge_semantic_outbox',
      ],
      schemaVersion: 4,
    });
    expect(new Set(drop)).toEqual(
      new Set(['mastra_knowledge_nodes', 'mastra_knowledge_records', 'mastra_knowledge_semantic_outbox']),
    );
  });

  it('drops nothing on an empty or clean schema-4 store, or schema-4 tables alone', () => {
    expect(legacyKnowledgeTablesToDrop({ tableNames: [] })).toEqual([]);
    expect(legacyKnowledgeTablesToDrop({ tableNames: [...KNOWLEDGE_PAGES_TABLE_NAMES], schemaVersion: 4 })).toEqual([]);
    expect(legacyKnowledgeTablesToDrop({ tableNames: [...KNOWLEDGE_PAGES_TABLE_NAMES] })).toEqual([]);
  });

  it('leaves a store that inspects clean once the listed tables are gone', () => {
    const tableNames = [...published, 'mastra_knowledge_pages'];
    const drop = new Set(legacyKnowledgeTablesToDrop({ tableNames, schemaVersion: 2 }));
    expect(drop.has('mastra_knowledge_pages')).toBe(false);
    const rest = tableNames.filter(name => !drop.has(name));
    expect(rest).toEqual(['mastra_knowledge_pages']);
  });
});

describe('schema 4 core loader', () => {
  it('refuses a core without the knowledge-pages feature', async () => {
    const load = createKnowledgePagesCoreLoader(new Set(['knowledge-v2']), async () => ({}));
    await expect(load()).rejects.toThrow(/knowledge-pages/);
  });

  it("hands back core's page-store runtime", async () => {
    class DepthError extends Error {}
    const storageModule = {
      assertKnowledgePageDescriptionWithinBound: () => {},
      assertKnowledgeNoteTextWithinBound: () => {},
      canonicalKnowledgeName: (name: string) => name.toLowerCase(),
      knowledgePositionBetween: () => 'm',
      MAX_KNOWLEDGE_MOVE_PAGES: 500,
      MAX_KNOWLEDGE_PAGE_DEPTH: 10,
      MAX_KNOWLEDGE_PAGE_LIST_LIMIT: 100,
      MAX_KNOWLEDGE_PAGE_LINKS: 10_000,
      KnowledgeMoveTooLargeError: Error,
      KnowledgePageDepthError: DepthError,
      KnowledgePageHasChildrenError: Error,
      KnowledgePageKeyConflictError: Error,
    };
    const load = createKnowledgePagesCoreLoader(new Set(['knowledge-pages']), async () => storageModule);
    const core = await load();
    expect(core.canonicalKnowledgeName('Atlas')).toBe('atlas');
    expect(core.MAX_KNOWLEDGE_PAGE_DEPTH).toBe(10);
    // Errors keep core's class identity, so `instanceof` checks against core's exports still hold.
    expect(new core.KnowledgePageDepthError('p')).toBeInstanceOf(DepthError);
    expect(await load()).toBe(core);
  });

  it('names what a core advertising knowledge-pages is missing', async () => {
    const load = createKnowledgePagesCoreLoader(new Set(['knowledge-pages']), async () => ({
      assertKnowledgePageDescriptionWithinBound: () => {},
      assertKnowledgeNoteTextWithinBound: () => {},
    }));
    await expect(load()).rejects.toThrow(/missing canonicalKnowledgeName,.*MAX_KNOWLEDGE_PAGE_LINKS/);
  });
});

describe('search hit order', () => {
  const hit = (id: string) => ({
    tier: 1,
    score: 5,
    matched: 1,
    points: 1,
    updatedAt: new Date(0),
    type: 'page' as const,
    id,
  });

  // The stores cut candidates with ORDER BY id in code point (UTF-8 byte) order, so the merge must agree.
  it('breaks a full tie by id in code point order, not UTF-16 order', () => {
    const ids = ['\u{10000}', '\uE000', 'b', 'a'];
    expect(
      ids
        .map(hit)
        .sort(compareKnowledgeSearchHits)
        .map(h => h.id),
    ).toEqual(['a', 'b', '\uE000', '\u{10000}']);
  });
});

describe('search words', () => {
  it('splits Chinese, Japanese and Korean runs into overlapping letter pairs (#32361)', () => {
    expect(knowledgeSearchWords('帮我给客户A开张专票')).toEqual([
      '帮我',
      '我给',
      '给客',
      '客户',
      'a',
      '开张',
      '张专',
      '专票',
    ]);
    expect(knowledgeSearchWords('データを検索')).toEqual(['デー', 'ータ', 'タを', 'を検', '検索']);
    expect(knowledgeSearchWords('환불 정책')).toEqual(['환불', '정책']);
    // One letter stays one word; CJK punctuation is not a word.
    expect(knowledgeSearchWords('税 发票，退单。')).toEqual(['税', '发票', '退单']);
    expect(knowledgeSearchWords('API设计 v2')).toEqual(['api', '设计', 'v2']);
    // Pieces without CJK letters split exactly as before, punctuation included.
    expect(knowledgeSearchWords('Error: a_b 50%')).toEqual(['error:', 'a_b', '50%']);
    // A long CJK sentence keeps the first 16 pairs.
    expect(knowledgeSearchWords('一二三四五六七八九十甲乙丙丁戊己庚辛')).toHaveLength(16);
  });

  it('drops full-width punctuation glued to Latin words between CJK runs', () => {
    expect(knowledgeSearchWords('客户A，退单')).toEqual(['客户', 'a', '退单']);
    expect(knowledgeSearchWords('设计（v2）')).toEqual(['设计', 'v2']);
    expect(knowledgeSearchWords('API，设计')).toEqual(['api', '设计']);
    expect(knowledgeSearchWords('「Mastra」と「API」：使い方')).toEqual(['mastra', 'と', 'api', '使い', 'い方']);
    expect(knowledgeSearchWords('A、B设计')).toEqual(['a', 'b', '设计']);
    // Pieces without CJK letters split exactly as before, punctuation included.
    expect(knowledgeSearchWords('Error:')).toEqual(['error:']);
    expect(knowledgeSearchWords('（v2）')).toEqual(['（v2）']);
  });

  it('counts word length in characters, not UTF-16 units', () => {
    const emoji = '\u{1F600}'.repeat(128);
    expect(knowledgeSearchWords(`a ${emoji}`)).toEqual(['a', emoji]);
    expect(() => knowledgeSearchWords(`${emoji}\u{1F600}`)).toThrow(/at most 128 characters; one word has 129/);
  });

  it('counts the word as typed, before lowercasing lengthens it', () => {
    const dotted = '\u0130'.repeat(128);
    expect(knowledgeSearchWords(dotted)).toEqual([dotted.toLowerCase()]);
    expect(() => knowledgeSearchWords(`${dotted}\u0130`)).toThrow(/one word has 129$/);
  });

  it('keeps splitting, lowercasing and deduplicating as before', () => {
    expect(knowledgeSearchWords('  Refund  refund POLICY\tpolicy\nrefunds ')).toEqual(['refund', 'policy', 'refunds']);
    expect(knowledgeSearchWords('   ')).toEqual([]);
  });

  it('refuses an over-long word anywhere in the query, even after 16 distinct words', () => {
    const words = Array.from({ length: 16 }, (_, i) => `w${i}`);
    expect(knowledgeSearchWords([...words, 'x'.repeat(128)].join(' '))).toEqual(words);
    expect(() => knowledgeSearchWords([...words, 'x'.repeat(129)].join(' '))).toThrow(/one word has 129$/);
    expect(() => knowledgeSearchWords([...words, 'w0', 'x'.repeat(129)].join(' '))).toThrow(/one word has 129$/);
  });
});

describe('compareKnowledgeItemLinkEnds', () => {
  it('orders ids by code point, as SQLite BINARY and Postgres COLLATE "C" do', () => {
    // U+FF5E sorts before U+1F600 by code point, but after it by UTF-16 unit (0xD83D).
    const wide = { pageId: 'p～', itemId: null };
    const astral = { pageId: 'p😀', itemId: null };
    expect(compareKnowledgeItemLinkEnds(wide, astral)).toBeLessThan(0);
    expect(compareKnowledgeItemLinkEnds(astral, wide)).toBeGreaterThan(0);
    expect(
      compareKnowledgeItemLinkEnds({ pageId: 'p', itemId: 'i😀' }, { pageId: 'p', itemId: 'i～' }),
    ).toBeGreaterThan(0);
    expect(compareKnowledgeItemLinkEnds({ pageId: 'a', itemId: null }, { pageId: 'a', itemId: 'x' })).toBeLessThan(0);
    expect(compareKnowledgeItemLinkEnds({ pageId: 'ab', itemId: null }, { pageId: 'a', itemId: null })).toBeGreaterThan(
      0,
    );
    expect(compareKnowledgeItemLinkEnds(astral, { ...astral })).toBe(0);
  });
});
