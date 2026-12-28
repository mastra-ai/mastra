import { stripVTControlCharacters } from 'node:util';
import type { KnowledgeNoteView, KnowledgePageDetail, KnowledgePageSummary } from '@mastra/platform';
import { describe, expect, it } from 'vitest';
import { themes } from '../theme.js';
import { authorKind, mapPanel, neighborhood } from './knowledge-charts.js';

const theme = themes.dark;
const plain = (lines: string[]) => lines.map(line => stripVTControlCharacters(line).trimEnd());

const at = '2026-12-17T10:00:00.000Z';
const page = (id: string, name: string, fields: Partial<KnowledgePageSummary> = {}): KnowledgePageSummary => ({
  id,
  scopeId: 'scope',
  parentId: null,
  isScope: false,
  name,
  version: 1,
  createdAt: at,
  updatedAt: at,
  ...fields,
});
const note = (id: string, pageId: string, author: string): KnowledgeNoteView => ({
  id,
  pageId,
  text: 'A fact.',
  stampScopeIds: [],
  mentions: [],
  provenance: { author },
  createdAt: at,
  updatedAt: at,
});

describe('Knowledge charts', () => {
  it('names who wrote something by kind', () => {
    expect(authorKind({ author: 'importer:kimp_1' })).toBe('imported');
    expect(authorKind({ author: 'agent:support' })).toBe('agents');
    expect(authorKind({ author: 'user:ana' })).toBe('people');
    expect(authorKind({ author: 'host' })).toBe('host');
    expect(authorKind(undefined)).toBe('host');
  });

  it('maps sources by size, when pages were written and by whom', () => {
    const day = 86_400_000;
    const start = Date.parse(at);
    const lines = plain(
      mapPanel(
        [
          { source: 'notion', weight: 21, at: start, author: { author: 'importer:kimp_1' } },
          { weight: 1, at: start + day, author: { author: 'importer:kimp_1' } },
          { source: 'fireflies', weight: 6, at: start + 2 * day, author: { author: 'agent:support' } },
        ],
        100,
        theme,
      ),
    );
    expect(lines[0]).toMatch(/── map ─+ 3 pages shown ─/);
    expect(lines[1]).toMatch(/^ sources █+ {2}● notion 21 {2}● fireflies 6$/);
    // Spread over days, the pages chart as a sparkline from oldest to newest.
    expect(lines[2]).toMatch(/^ written [▁-█ ]+ {2}newest .+ · oldest .+$/);
    expect(lines[3]).toMatch(/^ by {6}█+ {2}● imported 2 {2}● agents 1$/);
    // One page, or no room beside the bars, draws nothing.
    expect(mapPanel([{ weight: 1, at: start }], 100, theme)).toEqual([]);
    expect(
      mapPanel(
        [
          { weight: 1, at: start },
          { weight: 1, at: start },
        ],
        30,
        theme,
      ),
    ).toEqual([]);
  });

  it('draws a page with its ancestors, children, related pages, citations and notes', () => {
    const view: KnowledgePageDetail = {
      page: { ...page('p', 'Refund policy', { childCount: 3 }), body: '' },
      ancestors: [page('o', 'Organization', { isScope: true }), page('n', 'notion')],
      notes: [note('n1', 'p', 'agent:support'), note('n2', 'p', 'agent:support'), note('n3', 'p', 'importer:k')],
      notesNextCursor: null,
      related: [page('r1', 'Shipping'), page('r2', 'Returns')],
      mentionedBy: [note('m1', 'x', 'agent:a'), note('m2', 'x', 'agent:a'), note('m3', 'y', 'agent:a')],
    };
    expect(plain(neighborhood(view, 90, theme))).toEqual([
      ' ◇ Organization',
      ' └─ ◇ notion',
      '    └─ ◆ Refund policy',
      '       ├── holds ──── ▤ 3 child pages',
      '       ├── related ── ● Shipping  ● Returns',
      '       ├── cited by ─ ❝ 3 notes on 2 other pages',
      '       └── notes ──── ██████ 3 · 2 by agents · 1 imported',
      '           ✦ well connected',
    ]);
  });

  it('says so when nothing links to a page, and folds long ancestries', () => {
    const view: KnowledgePageDetail = {
      page: { ...page('p', 'Leaf'), body: '' },
      ancestors: ['a', 'b', 'c', 'd'].map(id => page(id, id.toUpperCase())),
      notes: [],
      notesNextCursor: null,
      related: [],
      mentionedBy: [],
    };
    expect(plain(neighborhood(view, 60, theme))).toEqual([
      ' ⋮',
      ' ◇ B',
      ' └─ ◇ C',
      '    └─ ◇ D',
      '       └─ ◆ Leaf',
      '          └── nothing links here yet',
    ]);
  });
});
