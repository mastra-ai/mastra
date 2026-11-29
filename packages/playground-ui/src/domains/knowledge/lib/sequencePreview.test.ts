import { describe, expect, it } from 'vitest';

import type { KnowledgeExplorerSequenceItem } from '../components/KnowledgePageExplorer';
import type { KnowledgePagePayload } from '../pageTypes';
import type { KnowledgePageTreeRow } from './pageTree';
import { composeSequenceRows, sequenceItemText } from './sequencePreview';
import type { SequencePreview, SequenceTreeEntry } from './sequencePreview';

const page = (id: string, extra: Partial<KnowledgePagePayload> = {}) =>
  ({ id, name: id, scopeId: 'org', parentId: 'org', isScope: false, position: 'a0', ...extra }) as KnowledgePagePayload;
const row = (id: string, depth: number, expanded = false): KnowledgePageTreeRow => ({
  page: page(id),
  depth,
  hasChildren: expanded,
  expanded,
});
const item = (id: string, extra: Partial<KnowledgeExplorerSequenceItem> = {}) =>
  ({ id, title: id, pageId: null, externalParentId: null, ...extra }) as KnowledgeExplorerSequenceItem;
const preview = (
  items: KnowledgeExplorerSequenceItem[],
  itemCount: number,
  orderBy: SequencePreview['orderBy'] = 'position',
) => ({ orderBy, items, itemCount }) satisfies SequencePreview;

const describeEntry = (entry: SequenceTreeEntry) =>
  entry.kind === 'page'
    ? `page:${entry.row.page.id}${entry.slot ? `#${entry.slot}` : ''}@${entry.row.depth}`
    : entry.kind === 'item'
      ? `item:${entry.item.id}#${entry.slot}@${entry.depth}`
      : `more:${entry.count}@${entry.depth}`;

describe('composeSequenceRows', () => {
  it('leaves rows alone without previews', () => {
    const rows = [row('org', 0, true), row('a', 1), row('b', 1)];
    expect(composeSequenceRows(rows, new Map()).map(describeEntry)).toEqual(['page:org@0', 'page:a@1', 'page:b@1']);
  });

  it('lists 5 items and 1 child page in their slots, and counts nothing more when all are shown', () => {
    const rows = [row('seq', 0, true), row('child', 1)];
    const items = [item('i1'), item('i2'), item('p', { pageId: 'child' }), item('i3'), item('i4')];
    for (const orderBy of ['position', 'timeline'] as const) {
      expect(composeSequenceRows(rows, new Map([['seq', preview(items, 5, orderBy)]])).map(describeEntry)).toEqual([
        'page:seq@0',
        'item:i1#1@1',
        'item:i2#2@1',
        orderBy === 'position' ? 'page:child#3@1' : 'page:child@1',
        'item:i3#4@1',
        'item:i4#5@1',
      ]);
    }
  });

  it('counts every list row not shown as more, a child page shown below included, and never repeats a page', () => {
    // The seed's Refund runbook: 7 items, the child page is the 7th, so the 5-row preview leaves 2 and the page renders below.
    const rows = [row('runbook', 0, true), row('approve', 1)];
    const items = ['check', 'under-90', 'issue', 'pending', 'tell'].map(id => item(id));
    const entries = composeSequenceRows(rows, new Map([['runbook', preview(items, 7)]])).map(describeEntry);
    expect(entries).toEqual([
      'page:runbook@0',
      'item:check#1@1',
      'item:under-90#2@1',
      'item:issue#3@1',
      'item:pending#4@1',
      'item:tell#5@1',
      'more:2@1',
      'page:approve@1',
    ]);
  });

  it('does not repeat a child page shown inside the first 5 below the preview', () => {
    const rows = [row('seq', 0, true), row('child', 1)];
    const items = [item('child-item', { pageId: 'child' }), item('a'), item('b'), item('c'), item('d')];
    const entries = composeSequenceRows(rows, new Map([['seq', preview(items, 7)]])).map(describeEntry);
    expect(entries.filter(entry => entry.startsWith('page:child'))).toEqual(['page:child#1@1']);
    expect(entries.at(-1)).toBe('more:2@1');
  });

  it('interleaves child pages by time on a timeline, as the route orders them', () => {
    const rows = [row('log', 0, true), row('p1', 1), row('p2', 1)];
    const items = [item('t5'), item('pp2', { pageId: 'p2' }), item('t4'), item('pp1', { pageId: 'p1' }), item('t3')];
    expect(composeSequenceRows(rows, new Map([['log', preview(items, 7, 'timeline')]])).map(describeEntry)).toEqual([
      'page:log@0',
      'item:t5#1@1',
      'page:p2@1',
      'item:t4#3@1',
      'page:p1@1',
      'item:t3#5@1',
      'more:2@1',
    ]);
  });

  it("keeps a shown child page's own open subtree with it, and the rows after the sequence", () => {
    const rows = [row('seq', 0, true), row('child', 1, true), row('grandchild', 2), row('next', 0)];
    const items = [item('a'), item('c', { pageId: 'child' })];
    expect(composeSequenceRows(rows, new Map([['seq', preview(items, 2)]])).map(describeEntry)).toEqual([
      'page:seq@0',
      'item:a#1@1',
      'page:child#2@1',
      'page:grandchild@2',
      'page:next@0',
    ]);
  });

  it('shows a collapsed sequence as one row', () => {
    const rows = [row('seq', 0)];
    expect(composeSequenceRows(rows, new Map([['seq', preview([item('a')], 1)]])).map(describeEntry)).toEqual([
      'page:seq@0',
    ]);
  });
});

describe('sequenceItemText', () => {
  it("uses the title, then the body's first line, then the type", () => {
    expect(sequenceItemText(item('x', { title: 'Deploy' }))).toBe('Deploy');
    expect(sequenceItemText(item('x', { title: null, body: '\n  First line\nSecond' }))).toBe('First line');
    expect(sequenceItemText(item('x', { title: null, body: null, type: 'step' }))).toBe('step');
    expect(sequenceItemText(item('x', { title: null, body: null, type: null }))).toBe('Untitled item');
  });
});
