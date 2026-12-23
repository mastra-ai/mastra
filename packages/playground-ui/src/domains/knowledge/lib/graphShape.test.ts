import { describe, expect, it } from 'vitest';

import type { KnowledgePagePayload } from '../pageTypes';
import {
  CROWD_MIN_SCALE,
  CROWD_START,
  GRAPH_CHILD_CAP,
  HIGHER_LEVEL_CAP,
  KNOWLEDGE_DOT_SIZE,
  PLACEHOLDER_CAP,
  READABLE_MIN_ZOOM,
  ROOT_CIRCLE_CAP,
  WANTED_CIRCLE_CAP,
  crowdScale,
  firstRingCircles,
  graphShape,
  isChildPlaceholder,
  isRestCircle,
  REST_BATCH,
  isScopeGroup,
  lazyGraph,
  restRevealKey,
  radialLayout,
} from './graphShape';
import { runLayout } from './layout';
import { KNOWLEDGE_PAGE_SIZE, KNOWLEDGE_SCOPE_SIZE } from './pageGraph';

const nobody = { author: 'agent' };
function page(id: string, parentId: string | null, fields: Partial<KnowledgePagePayload> = {}): KnowledgePagePayload {
  return {
    id,
    scopeId: 'site',
    parentId,
    isScope: parentId === null,
    position: id,
    name: id,
    version: 1,
    createdBy: nobody,
    updatedBy: nobody,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...fields,
  };
}

// site ─ blog ─ post-1 ─ draft
//      │      └ post-2
//      └ docs ─ guide
const pages = [
  page('site', null, { address: 'site:mastra' }),
  page('blog', 'site'),
  page('post-1', 'blog'),
  page('post-2', 'blog'),
  page('draft', 'post-1'),
  page('docs', 'site'),
  page('guide', 'docs'),
];

describe('graphShape', () => {
  describe('when a page is focused', () => {
    const shape = graphShape(pages, 'blog');

    it('counts parent links from the focus, either way they run', () => {
      expect(Object.fromEntries(shape.depth)).toEqual({
        blog: 0,
        site: 1,
        'post-1': 1,
        'post-2': 1,
        docs: 2,
        draft: 2,
        guide: 3,
      });
    });

    it('draws the focus, its parent and its children as full circles, and everything farther as dots', () => {
      expect(Object.fromEntries(shape.form)).toEqual({
        site: 'full',
        blog: 'full',
        'post-1': 'full',
        'post-2': 'full',
        draft: 'dot',
        docs: 'dot',
        guide: 'dot',
      });
    });

    it('colours each dot by the branch around the focus it hangs under', () => {
      expect(shape.branch.get('draft')).toBe('post-1');
      expect(shape.branch.get('guide')).toBe('site');
    });
  });

  describe('higher levels', () => {
    it("draws the focus's ancestors and every scope as circles however far they sit", () => {
      const shape = graphShape(pages, 'draft');
      expect(shape.form.get('blog')).toBe('full');
      expect(shape.form.get('site')).toBe('full');
      expect(shape.level.get('blog')).toBe('ancestor');
      expect(shape.level.get('site')).toBe('scope');
      // Not above the focus, so still dots.
      expect(shape.form.get('docs')).toBe('dot');
      expect(shape.form.get('guide')).toBe('dot');
      expect(shape.level.has('docs')).toBe(false);
    });

    it("draws a scope that is not on the focus's path as a circle too", () => {
      const other = page('other', null, { address: 'resource:docs' });
      const shape = graphShape([...pages, other, page('far', 'other')], 'draft');
      expect(shape.form.get('other')).toBe('dot');
      const reached = graphShape([...pages, page('nested', 'guide', { isScope: true, address: 'thread:1' })], 'draft');
      expect(reached.form.get('nested')).toBe('full');
      expect(reached.level.get('nested')).toBe('scope');
    });

    it('keeps the number of far circles under one page bounded, whatever other pages show', () => {
      const scopes = (parent: string, count: number) =>
        Array.from({ length: count }, (_, index) =>
          page(`${parent}-s${String(index).padStart(2, '0')}`, parent, {
            isScope: true,
            address: `thread:${parent}-${index}`,
          }),
        );
      const [guide, post] = [scopes('guide', 15), scopes('post-2', 6)];
      const shape = graphShape([...pages, ...guide, ...post], 'draft');
      const circles = (list: KnowledgePagePayload[]) => list.filter(({ id }) => shape.form.get(id) === 'full');
      expect(circles(guide)).toHaveLength(HIGHER_LEVEL_CAP);
      expect(circles(post)).toHaveLength(6);
      expect(circles(pages.filter(({ id }) => id === 'blog' || id === 'site'))).toHaveLength(2);
    });
  });

  describe('when a dot is focused', () => {
    it('grows it into a full circle, keeping the pages above it as circles', () => {
      const shape = graphShape(pages, 'draft');
      expect(shape.form.get('draft')).toBe('full');
      expect(shape.form.get('post-1')).toBe('full');
      // Two links up, so no longer a neighbour, but still above the focus: a circle, not a dot.
      expect(shape.form.get('blog')).toBe('full');
      expect(shape.level.get('blog')).toBe('ancestor');
    });
  });

  describe('when a page with no children is focused', () => {
    const siblings = Array.from({ length: 12 }, (_, index) =>
      page(`s${String(index).padStart(2, '0')}`, 'blog', { childCount: 2 }),
    );
    const leaf = page('leaf', 'blog', { childCount: 0 });
    const shape = graphShape([...pages, leaf, ...siblings], 'leaf');

    it('draws its first siblings as circles, the rest as dots', () => {
      // The blog's other children (post-1, post-2) come first in position order and take two of the slots.
      const circles = ['post-1', 'post-2', ...siblings.map(sibling => sibling.id)].filter(
        id => shape.form.get(id) === 'full',
      );
      expect(circles).toEqual(['post-1', 'post-2', 's00', 's01', 's02', 's03', 's04', 's05']);
      expect(circles).toHaveLength(ROOT_CIRCLE_CAP);
      expect(shape.form.get('s11')).toBe('dot');
      expect(shape.form.get('leaf')).toBe('full');
    });

    it('leaves a focus that has children with just its own children as circles', () => {
      const parent = graphShape([...pages, leaf, ...siblings], 'blog');
      expect(parent.form.get('s00')).toBe('full');
      expect(parent.form.get('draft')).toBe('dot');
      const nested = graphShape(pages, 'post-1');
      expect(nested.form.get('post-2')).toBe('dot');
    });
  });

  describe('when nothing is focused', () => {
    it('centres on the only root scope', () => {
      const shape = graphShape(pages, null);
      expect(shape.center).toBe('site');
      expect(shape.form.get('blog')).toBe('full');
      expect(shape.form.get('post-1')).toBe('dot');
    });

    it('centres on the first root and draws the other roots beside its children, as circles', () => {
      const shape = graphShape([...pages, page('other', null, { address: 'resource:docs', position: 'z' })], null);
      expect(shape.center).toBe('site');
      expect(shape.depth.get('other')).toBe(1);
      expect(shape.form.get('other')).toBe('full');
      expect(shape.form.get('blog')).toBe('full');
      expect(shape.form.get('post-1')).toBe('dot');
    });

    it('draws every child of the first root as a circle, as it would for a focused scope', () => {
      const many = Array.from({ length: 12 }, (_, index) => page(`c${String(index).padStart(2, '0')}`, 'site'));
      const unfocused = graphShape([...pages, ...many], null);
      const focused = graphShape([...pages, ...many], 'site');
      expect(many.every(child => unfocused.form.get(child.id) === 'full')).toBe(true);
      expect([...unfocused.form]).toEqual([...focused.form]);
    });
  });

  it('puts the other roots one link out even when the first root has a parent that is not loaded', () => {
    const pages = [
      page('a', 'cut-off', { position: 'a' }),
      page('b', null, { position: 'b' }),
      page('c', null, { position: 'c' }),
    ];
    const shape = graphShape(pages, null);
    expect(shape.center).toBe('a');
    expect(shape.depth.get('b')).toBe(1);
    expect(shape.depth.get('c')).toBe(1);
    expect(shape.form.get('b')).toBe('full');
  });

  it('draws a page the focus cannot reach as a dot', () => {
    const shape = graphShape([...pages, page('elsewhere', null)], 'blog');
    expect(shape.depth.has('elsewhere')).toBe(false);
    expect(shape.form.get('elsewhere')).toBe('dot');
  });
});

describe('radialLayout', () => {
  const size = (p: KnowledgePagePayload) => (graphShape(pages, 'blog').form.get(p.id) === 'full' ? 108 : 14);

  it('puts the focus at the centre and its parent straight above it', () => {
    const positions = radialLayout(pages, graphShape(pages, 'blog'), size);
    expect(positions.get('blog')).toEqual({ x: 0, y: 0 });
    const parent = positions.get('site');
    expect(parent?.x).toBeCloseTo(0);
    expect(parent?.y).toBeLessThan(0);
  });

  it('puts each depth on its own ring, farther out the deeper it is', () => {
    const positions = radialLayout(pages, graphShape(pages, 'blog'), size);
    const distance = (id: string) => Math.hypot(positions.get(id)?.x ?? 0, positions.get(id)?.y ?? 0);
    expect(distance('post-1')).toBeCloseTo(distance('site'));
    expect(distance('draft')).toBeGreaterThan(distance('post-1'));
    expect(distance('guide')).toBeGreaterThan(distance('docs'));
  });

  it('keeps children near their parent', () => {
    const positions = radialLayout(pages, graphShape(pages, 'blog'), size);
    const angle = (id: string) => Math.atan2(positions.get(id)?.y ?? 0, positions.get(id)?.x ?? 0);
    expect(Math.abs(angle('draft') - angle('post-1'))).toBeLessThan(Math.abs(angle('draft') - angle('post-2')));
  });

  describe('when the focus links to pages the hierarchy does not reach', () => {
    const strays = Array.from({ length: 9 }, (_, index) => page(`stray-${index}`, 'elsewhere'));
    const faraway = page('faraway', 'elsewhere');
    const all = [...pages, ...strays, faraway];
    const near = new Set(strays.map(stray => stray.id));
    const shape = graphShape(all, 'blog', near);
    const sizeOf = (p: KnowledgePagePayload) => (shape.form.get(p.id) === 'full' ? 108 : 20);
    const positions = radialLayout(all, shape, sizeOf, near);
    const at = (id: string) => positions.get(id) ?? { x: NaN, y: NaN };
    const gap = (a: string, b: string) =>
      Math.hypot(at(a).x - at(b).x, at(a).y - at(b).y) - (sizeOf(byId(a)) + sizeOf(byId(b))) / 2;
    const byId = (id: string) => all.find(p => p.id === id) as KnowledgePagePayload;
    const toSegment = (id: string, from: string, to: string) => {
      const [p, a, b] = [at(id), at(from), at(to)];
      const length = Math.hypot(b.x - a.x, b.y - a.y) ** 2;
      const t = Math.max(0, Math.min(1, ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / length));
      return Math.hypot(p.x - (a.x + t * (b.x - a.x)), p.y - (a.y + t * (b.y - a.y))) - sizeOf(byId(id)) / 2;
    };
    const ends = [...near];

    it('draws each link end as a labelled circle, like the focus children, and leaves far strays as dots', () => {
      for (const id of ends) expect(shape.form.get(id)).toBe('full');
      expect(shape.form.get('faraway')).toBe('dot');
    });

    it('keeps every circle clear of the focus, its parent, its children and each other', () => {
      for (const id of ends) {
        for (const other of ['blog', 'site', 'post-1', 'post-2', 'docs', ...ends.filter(end => end !== id)]) {
          expect(gap(id, other), `${id} vs ${other}`).toBeGreaterThanOrEqual(0);
        }
      }
    });

    it('keeps them off the line from the focus to its parent and to each child', () => {
      for (const id of ends) {
        for (const to of ['site', 'post-1', 'post-2']) {
          expect(toSegment(id, 'blog', to), `${id} on blog->${to}`).toBeGreaterThanOrEqual(0);
        }
      }
    });

    it('leaves them on the outer ring when they are not links of the focus', () => {
      const plain = radialLayout(all, graphShape(all, 'blog'), size);
      const far = (id: string) => Math.hypot(plain.get(id)?.x ?? 0, plain.get(id)?.y ?? 0);
      expect(far('stray-0')).toBeGreaterThan(far('draft'));
    });
  });

  describe('when the focus has children and links to pages in other branches', () => {
    // hub has 14 children, each with a grandchild (a dot), and 14 links into other branches.
    const kids = Array.from({ length: 14 }, (_, index) => page(`kid-${index}`, 'hub'));
    const grandkids = kids.map(kid => page(`${kid.id}-child`, kid.id));
    const strays = Array.from({ length: 14 }, (_, index) => page(`stray-${index}`, 'elsewhere'));
    const all = [page('site', null), page('hub', 'site'), ...kids, ...grandkids, page('elsewhere', null), ...strays];
    const near = new Set(strays.map(stray => stray.id));
    const shape = graphShape(all, 'hub', near);
    const sizeOf = (p: KnowledgePagePayload) =>
      strays.some(s => s.id === p.id) ? 86 : shape.form.get(p.id) === 'full' ? 76 : 20;
    const positions = radialLayout(all, shape, sizeOf, near);
    const at = (id: string) => positions.get(id) ?? { x: NaN, y: NaN };
    const from = (id: string) => Math.hypot(at(id).x, at(id).y);
    const reach = (id: string) => from(id) + sizeOf(all.find(p => p.id === id) as KnowledgePagePayload) / 2;

    it('puts the link ends on a ring beyond the children and the dots under them', () => {
      const inner = Math.max(...kids.map(kid => reach(kid.id)), ...grandkids.map(kid => reach(kid.id)));
      for (const stray of strays) expect(from(stray.id) - 43, stray.id).toBeGreaterThanOrEqual(inner);
    });

    it('keeps every link end at least 16px clear of every other drawn page', () => {
      const drawn = all.filter(p => positions.has(p.id) && p.id !== 'elsewhere');
      for (const stray of strays) {
        for (const other of drawn.filter(p => p.id !== stray.id)) {
          const gap =
            Math.hypot(at(stray.id).x - at(other.id).x, at(stray.id).y - at(other.id).y) - (86 + sizeOf(other)) / 2;
          expect(gap, `${stray.id} vs ${other.id}`).toBeGreaterThanOrEqual(other.id.startsWith('stray') ? 16 : 0);
        }
      }
    });

    it('leaves the children ring where it was', () => {
      const without = radialLayout(all, graphShape(all, 'hub'), sizeOf);
      for (const kid of kids) expect(positions.get(kid.id)).toEqual(without.get(kid.id));
    });
  });

  describe('when the focus has no children but links to pages in other branches', () => {
    const strays = Array.from({ length: 4 }, (_, index) => page(`stray-${index}`, 'elsewhere'));
    const all = [page('site', null), page('ward', 'site'), page('elsewhere', null), ...strays];
    const near = new Set(strays.map(stray => stray.id));
    const shape = graphShape(all, 'ward', near);
    const positions = radialLayout(all, shape, p => (strays.some(s => s.id === p.id) ? 86 : 76), near);

    it('keeps them on a ring close around it, not floating far off', () => {
      for (const stray of strays) {
        const { x, y } = positions.get(stray.id) ?? { x: NaN, y: NaN };
        expect(Math.hypot(x, y), stray.id).toBeLessThan(300);
      }
    });
  });

  it('lays the same pages out the same way every time', () => {
    const shape = graphShape(pages, 'blog');
    expect(radialLayout(pages, shape, size)).toEqual(radialLayout([...pages].reverse(), shape, size));
  });
});

describe('lazyGraph', () => {
  const base = { rootKey: '', openGroups: new Set<string>() };

  it('draws the focus, two links around it, and its whole path up, but not farther cousins', () => {
    const deep = [...pages, page('deeper', 'draft')];
    const graph = lazyGraph({
      ...base,
      pages: deep,
      loadedParents: new Set(['', 'site', 'blog', 'post-1', 'draft', 'docs']),
      focusId: 'draft',
    });
    expect(graph.pages.map(p => p.id).sort()).toEqual(['blog', 'deeper', 'draft', 'post-1', 'site']);
    expect(graph.wanted).toEqual(['draft', 'post-1']);
  });

  it('does not draw placeholder dots for children already present on the opening graph', () => {
    const input = {
      ...base,
      loadedParents: new Set(['']),
      focusId: 'site',
      pages: [page('site', null, { childCount: 2 }), page('one', 'site'), page('two', 'site')],
    };
    expect(lazyGraph(input).pages.filter(isChildPlaceholder)).toHaveLength(0);
    expect(lazyGraph({ ...input, pages: input.pages.slice(0, 2) }).pages.filter(isChildPlaceholder)).toHaveLength(1);
  });

  it('stands in one dot for all the children of a page whose level has not loaded, from its count', () => {
    const graph = lazyGraph({
      ...base,
      pages: [page('site', null, { address: 'site:mastra' }), page('blog', 'site', { childCount: 281 })],
      loadedParents: new Set(['', 'site']),
      focusId: 'site',
    });
    const standIns = graph.pages.filter(isChildPlaceholder);
    expect(standIns).toHaveLength(1);
    expect(standIns.every(p => p.parentId === 'blog')).toBe(true);
    expect(standIns[0]?.name).toBe('281 pages under blog');
  });

  it("draws the top level exactly as it draws a focus on the first root's scope, with the same hidden count past the cap", () => {
    const kids = Array.from({ length: 60 }, (_, index) =>
      page(`k${String(index).padStart(2, '0')}`, 'site', { childCount: 3 }),
    );
    const input = { ...base, pages: [page('site', null, { address: 'site:mastra', childCount: 60 }), ...kids] };
    const loaded = new Set(['', 'site']);
    const none = lazyGraph({ ...input, loadedParents: loaded, focusId: null });
    const scope = lazyGraph({ ...input, loadedParents: loaded, focusId: 'site' });
    const shapeOf = (graph: typeof none, focus: string | null) => {
      const shape = graphShape(graph.pages, focus ?? graph.hub);
      return { center: shape.center, form: [...shape.form], depth: [...shape.depth] };
    };
    expect(none.hub).toBe('site');
    expect(none.pages.map(p => p.id)).toEqual(scope.pages.map(p => p.id));
    expect(shapeOf(none, null)).toEqual(shapeOf(scope, 'site'));
    // Past GRAPH_CHILD_CAP the rest is one "+N more" circle on the hub, not a fetch of the whole tree.
    const rest = none.pages.find(isRestCircle);
    expect(rest?.name).toBe(`+${60 - GRAPH_CHILD_CAP} more`);
    expect(none.wanted.length).toBeLessThanOrEqual(WANTED_CIRCLE_CAP + 2);
  });

  it("with nothing focused, draws the roots, their first children, and those children's own children", () => {
    const kids = Array.from({ length: 12 }, (_, index) =>
      page(`k${String(index).padStart(2, '0')}`, 'site', { childCount: 2 }),
    );
    const grand = page('g', 'k00');
    const graph = lazyGraph({
      ...base,
      pages: [
        page('site', null, { address: 'site:mastra', childCount: 12, position: 'a' }),
        page('other', null, { position: 'b' }),
        ...kids,
        grand,
      ],
      loadedParents: new Set(['', 'site', 'other', 'k00']),
      focusId: null,
    });
    const ids = graph.pages.map(p => p.id);
    expect(ids).toContain('g');
    // Every child of the first root is a circle, so each one that has not loaded stands in one dot for its children.
    expect(graph.hub).toBe('site');
    expect(graph.pages.filter(p => isChildPlaceholder(p) && p.parentId === 'k11')).toHaveLength(1);
    expect(graph.pages.filter(p => isChildPlaceholder(p) && p.parentId === 'k01')).toHaveLength(1);
    expect(graph.wanted).toEqual(expect.arrayContaining(['site', 'other', 'k00', 'k01', 'k11']));
  });

  describe('with nothing focused and many root scopes', () => {
    const roots = (count: number) =>
      Array.from({ length: count }, (_, index) =>
        page(`r${String(index).padStart(2, '0')}`, null, { address: `team:${index}` }),
      );
    const drawnRoots = (graph: ReturnType<typeof lazyGraph>) =>
      graph.pages.filter(p => p.parentId === null).map(p => p.id);

    it('draws every root scope while there are up to 24 of them', () => {
      const all = roots(14);
      const graph = lazyGraph({ ...base, pages: all, loadedParents: new Set(['']), focusId: null });
      expect(drawnRoots(graph).sort()).toEqual(all.map(p => p.id));
      expect(graph.pages.find(isRestCircle)).toBeUndefined();
      // Every drawn root is a full circle.
      const shape = graphShape(graph.pages, graph.hub);
      expect(all.every(p => shape.form.get(p.id) === 'full')).toBe(true);
    });

    it('counts the roots past 24 in a "+N more" circle instead of dropping them, and reveals them a batch at a time', () => {
      const all = roots(30);
      const input = { ...base, pages: all, loadedParents: new Set(['']), focusId: null };
      const graph = lazyGraph(input);
      expect(drawnRoots(graph)).toHaveLength(24);
      const rest = graph.pages.find(isRestCircle);
      if (!rest) throw new Error('no rest circle');
      expect(rest.name).toBe('+6 more scopes');
      expect(rest?.parentId).toBe(graph.hub);
      expect(rest?.childCount).toBe(6);
      // The roots' rest circle is its own, apart from the hub's children's.
      expect(restRevealKey(rest)).toBe('');
      // Only the drawn roots have their children fetched.
      expect(graph.wanted).toHaveLength(24);
      const shape = graphShape(graph.pages, graph.hub);
      expect(shape.form.get(rest.id)).toBe('full');

      const revealed = lazyGraph({ ...input, revealed: new Map([['', REST_BATCH]]) });
      expect(drawnRoots(revealed)).toHaveLength(30);
      expect(revealed.pages.find(isRestCircle)).toBeUndefined();
    });

    it('gives the circles to root scopes with pages, then the most recently active, before list order', () => {
      const all = [
        ...roots(26),
        page('zz-busy', null, { address: 'rules:tylerbarnes', childCount: 4 }),
        page('zz-fresh', null, { address: 'conventions:mastra', updatedAt: '2026-11-20T00:00:00.000Z' }),
      ];
      const graph = lazyGraph({ ...base, pages: all, loadedParents: new Set(['']), focusId: null });
      const drawn = drawnRoots(graph);
      expect(drawn).toContain('zz-busy');
      expect(drawn).toContain('zz-fresh');
      expect(graph.pages.find(isRestCircle)?.name).toBe('+4 more scopes');
    });
  });

  it("with a childless page focused, stands in one dot for each sibling's children", () => {
    const siblings = Array.from({ length: 10 }, (_, index) =>
      page(`s${String(index).padStart(2, '0')}`, 'blog', { childCount: 3 }),
    );
    const graph = lazyGraph({
      ...base,
      pages: [
        page('site', null),
        page('blog', 'site', { childCount: 11 }),
        page('leaf', 'blog', { childCount: 0 }),
        ...siblings,
      ],
      loadedParents: new Set(['', 'site', 'blog', 'leaf']),
      focusId: 'leaf',
    });
    const standIns = (parent: string) => graph.pages.filter(p => isChildPlaceholder(p) && p.parentId === parent);
    expect(standIns('s00').map(p => p.name)).toEqual(['3 pages under s00']);
    expect(standIns('s09')).toHaveLength(0);
    expect(graph.wanted).toEqual(expect.arrayContaining(['leaf', 'blog', 's00']));
    expect(graph.wanted).not.toContain('s09');
  });

  it('caps the children it draws and counts the rest', () => {
    const many = Array.from({ length: 60 }, (_, index) => page(`p${String(index).padStart(2, '0')}`, 'blog'));
    const graph = lazyGraph({
      ...base,
      pages: [page('site', null), page('blog', 'site', { childCount: 60 }), ...many],
      loadedParents: new Set(['', 'site', 'blog']),
      focusId: 'blog',
    });
    expect(graph.hiddenChildren.get('blog')).toEqual({ hidden: 60 - GRAPH_CHILD_CAP, drawn: GRAPH_CHILD_CAP });
    const rest = graph.pages.find(isRestCircle);
    expect(rest?.name).toBe(`+${60 - GRAPH_CHILD_CAP} more`);
    expect(rest?.parentId).toBe('blog');
    expect(rest && restRevealKey(rest)).toBe('blog');
  });

  it('draws a batch more children for each reveal, and drops the rest circle once all are drawn', () => {
    const many = Array.from({ length: 60 }, (_, index) => page(`p${String(index).padStart(2, '0')}`, 'blog'));
    const input = {
      ...base,
      pages: [page('site', null), page('blog', 'site', { childCount: 60 }), ...many],
      loadedParents: new Set(['', 'site', 'blog']),
      focusId: 'blog',
    };
    const kids = (graph: ReturnType<typeof lazyGraph>) =>
      graph.pages.filter(candidate => candidate.parentId === 'blog' && !isRestCircle(candidate)).length;
    const once = lazyGraph({ ...input, revealed: new Map([['blog', REST_BATCH]]) });
    expect(kids(once)).toBe(GRAPH_CHILD_CAP + REST_BATCH);
    expect(once.pages.find(isRestCircle)).toBeUndefined();
    const part = lazyGraph({ ...input, cap: 40, revealed: new Map([['blog', 5]]) });
    expect(kids(part)).toBe(45);
    expect(part.pages.find(isRestCircle)?.name).toBe('+15 more');
  });

  it('collapses sibling memory scopes into one circle per type until opened, but not under the focus', () => {
    const threads = Array.from({ length: 5 }, (_, index) =>
      page(`t${index}`, 'resource', { isScope: true, address: `thread:${index}` }),
    );
    const input = {
      ...base,
      pages: [
        page('site', null, { position: 'a' }),
        page('resource', null, { address: 'resource:docs', position: 'b' }),
        ...threads,
      ],
      loadedParents: new Set(['', 'site', 'resource']),
      focusId: null,
    };
    const collapsed = lazyGraph(input);
    const groups = collapsed.pages.filter(isScopeGroup);
    expect(groups.map(p => p.name)).toEqual(['5 thread scopes']);
    expect(collapsed.pages.some(p => p.id === 't0')).toBe(false);

    const opened = lazyGraph({ ...input, openGroups: new Set([groups[0]?.id]) });
    expect(opened.pages.filter(p => p.id.startsWith('t'))).toHaveLength(5);

    const focused = lazyGraph({ ...input, focusId: 'resource' });
    expect(focused.pages.some(isScopeGroup)).toBe(false);
  });

  it('wants the roots when nothing is focused', () => {
    const graph = lazyGraph({
      ...base,
      pages: [page('a', null), page('b', null)],
      loadedParents: new Set(['']),
      focusId: null,
    });
    expect(graph.wanted).toEqual(['a', 'b']);
  });

  it('also wants the children of the circles it draws, so their children show as dots, up to a cap', () => {
    const kids = Array.from({ length: 40 }, (_, index) =>
      page(`k${String(index).padStart(2, '0')}`, 'site', { childCount: 3 }),
    );
    const graph = lazyGraph({
      ...base,
      pages: [page('site', null, { address: 'site:mastra' }), ...kids, page('leaf', 'site')],
      loadedParents: new Set(['', 'site']),
      focusId: 'site',
    });
    expect(graph.wanted[0]).toBe('site');
    expect(graph.wanted).toHaveLength(1 + WANTED_CIRCLE_CAP);
    expect(graph.wanted).not.toContain('leaf');
  });

  it('keeps wanting a circle once its children have loaded, so the host does not drop the level again', () => {
    const input = {
      ...base,
      pages: [page('site', null, { address: 'site:mastra' }), page('blog', 'site', { childCount: 2 })],
      focusId: 'site',
    };
    const before = lazyGraph({ ...input, loadedParents: new Set(['', 'site']) });
    const after = lazyGraph({ ...input, loadedParents: new Set(['', 'site', 'blog']) });
    expect(before.wanted).toEqual(['site', 'blog']);
    expect(after.wanted).toEqual(before.wanted);
  });
});

describe('crowdScale', () => {
  it('leaves a ring that fits at full size', () => {
    expect(crowdScale(1)).toBe(1);
    expect(crowdScale(CROWD_START)).toBe(1);
  });

  it('shrinks a crowded ring, but never below the smallest size', () => {
    expect(crowdScale(CROWD_START * 2)).toBeLessThan(1);
    expect(crowdScale(45)).toBeGreaterThanOrEqual(CROWD_MIN_SCALE);
    expect(crowdScale(10_000)).toBe(CROWD_MIN_SCALE);
  });
});

describe('readable framing', () => {
  it('staggers 45 circles over rows so all of them stay within reach of the centre at the readable zoom', () => {
    const kids = Array.from({ length: 45 }, (_, index) =>
      page(`c${index}`, 'hub', { position: `a${String(index).padStart(2, '0')}` }),
    );
    const all = [page('hub', null), ...kids];
    const positions = radialLayout(all, graphShape(all, 'hub'), () => 76);
    const farthest = Math.max(
      ...kids.map(kid => Math.hypot(positions.get(kid.id)?.x ?? 0, positions.get(kid.id)?.y ?? 0)),
    );
    // A pane 900px tall shows 450 / READABLE_MIN_ZOOM of the graph either side of the centre.
    expect(farthest + 76 / 2).toBeLessThan(450 / READABLE_MIN_ZOOM);
    const rings = new Set(
      kids.map(kid => Math.round(Math.hypot(positions.get(kid.id)?.x ?? 0, positions.get(kid.id)?.y ?? 0))),
    );
    expect(rings.size).toBeGreaterThan(1);
  });

  it('never frames the graph below a zoom at which circle names can be read', () => {
    expect(READABLE_MIN_ZOOM).toBeGreaterThanOrEqual(0.7);
  });
});

/** Where the graph draws each page: the radial layout, then the pass that pushes overlapping circles apart. */
function laidOut(pages: KnowledgePagePayload[], center: string | null, links: ReadonlySet<string> = new Set()) {
  const shape = graphShape(pages, center, links);
  const full = (id: string) => shape.form.get(id) === 'full';
  const crowd = crowdScale(firstRingCircles(pages, shape));
  const sizeOf = (p: Pick<KnowledgePagePayload, 'id'>) => {
    if (!full(p.id)) return KNOWLEDGE_DOT_SIZE;
    if (p.id === shape.center) return Math.round(KNOWLEDGE_SCOPE_SIZE * 1.2);
    const size = Math.round(KNOWLEDGE_PAGE_SIZE * (shape.linked.has(p.id) ? 0.8 : 1));
    return shape.depth.get(p.id) === 1 ? Math.round(size * crowd) : size;
  };
  const seeds = radialLayout(pages, shape, sizeOf, links);
  const positions = runLayout(
    pages.map(p => ({ id: p.id, size: sizeOf(p), padding: full(p.id) ? 24 : 4, initial: seeds.get(p.id) })),
    [],
    { ticks: 0 },
  );
  /** The least space between the edges of any two of these pages, where the radial layout puts them. */
  const clearance = (ids: string[]) =>
    Math.min(
      ...ids.flatMap((a, index) =>
        ids.slice(index + 1).map(b => {
          const [from, to] = [seeds.get(a), seeds.get(b)];
          if (!from || !to) throw new Error(`${a} or ${b} is not placed`);
          return Math.hypot(from.x - to.x, from.y - to.y) - (sizeOf({ id: a }) + sizeOf({ id: b })) / 2;
        }),
      ),
    );
  return { shape, positions, clearance };
}

describe('loading a level keeps the graph still', () => {
  const base = { rootKey: '', openGroups: new Set<string>() };
  // org ─ resource (the level that loads) ─ ...its children
  //     ├ guides ─ g0..g2
  //     └ notes ─ n0, n1
  const around = [
    page('org', null, { address: 'org:acme', position: 'a' }),
    page('resource', 'org', { isScope: true, address: 'resource:docs', position: 'b' }),
    page('guides', 'org', { position: 'c', childCount: 3 }),
    ...['g0', 'g1', 'g2'].map(id => page(id, 'guides')),
    page('notes', 'org', { position: 'd', childCount: 2 }),
    ...['n0', 'n1'].map(id => page(id, 'notes')),
  ];
  const threads = (count: number) =>
    Array.from({ length: count }, (_, index) =>
      page(`t${String(index).padStart(3, '0')}`, 'resource', { isScope: true, address: `thread:${index}` }),
    );
  // Scopes of as many types as there are scopes, so none of them group.
  const mixedScopes = (count: number) =>
    Array.from({ length: count }, (_, index) =>
      page(`s${index}`, 'resource', { isScope: true, address: `kind${index}:${index}` }),
    );
  const plain = (count: number) =>
    Array.from({ length: count }, (_, index) => page(`p${String(index).padStart(3, '0')}`, 'resource'));

  function draw(children: KnowledgePagePayload[], loaded: boolean, cached: KnowledgePagePayload[] = []) {
    const pages = around.map(p => (p.id === 'resource' ? { ...p, childCount: children.length } : p));
    const graph = lazyGraph({
      ...base,
      pages: [...pages, ...(loaded ? children : cached)],
      loadedParents: new Set(['', 'org', 'guides', 'notes', ...(loaded ? ['resource'] : [])]),
      focusId: null,
    });
    return { graph, ...laidOut(graph.pages, graph.hub) };
  }

  const cases: [string, KnowledgePagePayload[], KnowledgePagePayload[]?][] = [
    ['404 thread scopes that collapse into one group', threads(404)],
    ['three thread scopes, the fewest that group', threads(3)],
    ['one page', plain(1)],
    ['two pages', plain(2)],
    ['six pages', plain(6)],
    ['pages and thread scopes mixed', [...plain(2), ...threads(5)]],
    ['children already cached before the level opens', plain(5), plain(5).slice(0, 2)],
    ['nine pages', plain(9)],
    ['twenty pages', plain(20)],
    ['sixty pages', plain(60)],
    ['two scopes of different types', mixedScopes(2)],
    ['five scopes of different types', mixedScopes(5)],
  ];

  it.each(cases)('stands in one dot for %s and leaves every other page where it was', (_, children, cached) => {
    const before = draw(children, false, cached);
    const after = draw(children, true);
    const standIns = before.graph.pages.filter(isChildPlaceholder);
    expect(standIns).toHaveLength(1);
    expect(standIns[0]?.name).toBe(`${children.length} ${children.length === 1 ? 'page' : 'pages'} under resource`);
    for (const id of ['org', 'resource', 'guides', 'notes', 'g0', 'g1', 'g2', 'n0', 'n1']) {
      expect(after.positions.get(id), id).toEqual(before.positions.get(id));
    }
  });

  it('puts the group circle where the stand-in dot was', () => {
    const before = draw(threads(404), false);
    const after = draw(threads(404), true);
    const standIn = before.graph.pages.find(isChildPlaceholder);
    const group = after.graph.pages.find(isScopeGroup);
    expect(group?.name).toBe('404 thread scopes');
    const was = before.positions.get(standIn?.id ?? '');
    const is = after.positions.get(group?.id ?? '');
    expect(is?.x).toBeCloseTo(was?.x ?? NaN, 6);
    expect(is?.y).toBeCloseTo(was?.y ?? NaN, 6);
  });

  it('keeps the roots "+N more" circle where it was when a level loads', () => {
    const extra = Array.from({ length: 40 }, (_, index) =>
      page(`root${String(index).padStart(3, '0')}`, null, { position: `z${index}` }),
    );
    const withRoots = (children: KnowledgePagePayload[], loaded: boolean) => {
      const pages = [...around, ...extra].map(p => (p.id === 'resource' ? { ...p, childCount: children.length } : p));
      const graph = lazyGraph({
        ...base,
        pages: [...pages, ...(loaded ? children : [])],
        loadedParents: new Set(['', 'org', 'guides', 'notes', ...(loaded ? ['resource'] : [])]),
        focusId: null,
      });
      return { graph, ...laidOut(graph.pages, graph.hub) };
    };
    const before = withRoots(threads(404), false);
    const after = withRoots(threads(404), true);
    const rest = before.graph.pages.find(isRestCircle);
    expect(rest).toBeDefined();
    expect(after.positions.get(rest?.id ?? '')).toEqual(before.positions.get(rest?.id ?? ''));
  });

  describe.each([3, 11, 20])('beside %i other pages', siblings => {
    const open = (children: KnowledgePagePayload[], loaded: boolean) => {
      const pages = [
        page('org', null, { address: 'org:acme', position: 'a', childCount: siblings + 1 }),
        page('resource', 'org', {
          isScope: true,
          address: 'resource:docs',
          position: 'b',
          childCount: children.length,
        }),
        ...Array.from({ length: siblings }, (_, index) =>
          page(`s${String(index).padStart(2, '0')}`, 'org', { position: `c${String(index).padStart(2, '0')}` }),
        ),
        ...(loaded ? children : []),
      ];
      const loadedParents = new Set(['', 'org', ...(loaded ? ['resource'] : [])]);
      const graph = lazyGraph({ ...base, pages, loadedParents, focusId: null });
      return { graph, ...laidOut(graph.pages, graph.hub) };
    };

    it.each([
      ['48 pages', plain(48)],
      ['404 thread scopes', threads(404)],
      ['two scopes of different types', mixedScopes(2)],
      ['five scopes of different types', mixedScopes(5)],
      ['twelve scopes of different types', mixedScopes(12)],
      ['pages and scopes of different types', [...plain(6), ...mixedScopes(4)]],
    ])('draws every page where it was once %s load', (_, children) => {
      const before = open(children, false);
      const after = open(children, true);
      for (const { id } of before.graph.pages.filter(p => !isChildPlaceholder(p))) {
        expect(after.positions.get(id), id).toEqual(before.positions.get(id));
      }
    });

    it.each([2, 5, 8])('places %i scopes of different types clear of each other', count => {
      const { shape, clearance } = open(mixedScopes(count), true);
      const ids = mixedScopes(count).map(scope => scope.id);
      expect(ids.every(id => shape.form.get(id) === 'full')).toBe(true);
      expect(clearance(ids)).toBeGreaterThanOrEqual(20);
    });
  });

  describe('when the level that loads is the one at the centre', () => {
    const levels: [string, KnowledgePagePayload[]][] = [
      ['one page', plain(1)],
      ['six pages', plain(6)],
      ['twenty pages', plain(20)],
      ['48 pages', plain(48)],
      ['sixty pages', plain(60)],
      ['five scopes of different types', mixedScopes(5)],
      ['twelve scopes of different types', mixedScopes(12)],
      ['pages with children of their own', plain(20).map((p, index) => ({ ...p, childCount: (index % 3) * 7 }))],
    ];

    it.each(levels)("draws every other page where it was once the focused page's %s load", (_, level) => {
      const links = Array.from({ length: 3 }, (_, index) => page(`link${index}`, 'elsewhere'));
      const draw = (children: KnowledgePagePayload[], loaded: string[]) => {
        const pages = [
          page('org', null, { isScope: true, address: 'org:acme', childCount: 3 }),
          page('resource', 'org', { childCount: level.length }),
          page('guides', 'org', { childCount: 12 }),
          page('notes', 'org', { childCount: 6 }),
          ...children,
        ];
        const loadedParents = new Set(['', 'org', ...loaded]);
        const graph = lazyGraph({ ...base, pages, loadedParents, focusId: 'resource' });
        const shown = [...graph.pages, ...links];
        return { shown, ...laidOut(shown, 'resource', new Set(links.map(link => link.id))) };
      };
      const before = draw([], []);
      const after = draw(
        level.map(p => ({ ...p, parentId: 'resource' })),
        ['resource'],
      );
      expect(before.positions.has('guides')).toBe(true);
      for (const { id } of before.shown.filter(p => !isChildPlaceholder(p))) {
        expect(after.positions.get(id), id).toEqual(before.positions.get(id));
      }
    });

    // Past 23 other roots, the rest share one '+N more scopes' circle, which must stay put too.
    describe.each([5, 30])('with %i other roots', roots => {
      it.each(levels)('with nothing focused, draws the other roots where they were once %s load', (_, level) => {
        const draw = (children: KnowledgePagePayload[], loaded: string[]) => {
          const pages = [
            page('org', null, { isScope: true, address: 'org:acme', position: 'a', childCount: level.length }),
            ...Array.from({ length: roots }, (_, index) =>
              page(`team${index}`, null, {
                isScope: true,
                address: `team:${index}`,
                position: `b${String(index).padStart(2, '0')}`,
              }),
            ),
            ...children,
          ];
          const graph = lazyGraph({ ...base, pages, loadedParents: new Set(['', ...loaded]), focusId: null });
          return { graph, ...laidOut(graph.pages, graph.hub) };
        };
        const before = draw([], []);
        const after = draw(
          level.map(p => ({ ...p, parentId: 'org' })),
          ['org'],
        );
        expect(before.positions.has('team4')).toBe(true);
        expect(before.graph.pages.some(isRestCircle)).toBe(roots > 23);
        for (const { id } of before.graph.pages.filter(p => !isChildPlaceholder(p))) {
          expect(after.positions.get(id), id).toEqual(before.positions.get(id));
        }
      });
    });
  });

  describe.each([3, 6, 12, 20])('with a page focused that has %i children', childCount => {
    // great ─ grand ─ parent ─┬ focus ─ k00 (a level that loads), k01, ...
    //                         └ eight siblings
    const path = [
      page('great', null, { isScope: true, address: 'org:acme', childCount: 1 }),
      page('grand', 'great', { childCount: 1 }),
      page('parent', 'grand', { childCount: 9 }),
      page('focus', 'parent', { childCount, position: 'm' }),
    ];
    const siblings = Array.from({ length: 8 }, (_, index) => page(`sibling${index}`, 'parent'));
    const kids = Array.from({ length: childCount }, (_, index) => page(`k${String(index).padStart(2, '0')}`, 'focus'));
    const under = (pages: KnowledgePagePayload[], parentId: string) => pages.map(p => ({ ...p, parentId }));

    const focused = (pages: KnowledgePagePayload[], loaded: string[]) => {
      const loadedParents = new Set(['', 'great', 'grand', 'focus', ...loaded]);
      const graph = lazyGraph({ ...base, pages, loadedParents, focusId: 'focus' });
      return { graph, ...laidOut(graph.pages, 'focus') };
    };

    it.each([
      ['six pages', plain(6)],
      ['twenty pages', plain(20)],
      ['two scopes of different types', mixedScopes(2)],
      ['five scopes of different types', mixedScopes(5)],
    ])('draws every page where it was once a child loads %s', (_, level) => {
      const children = under(level, 'k00');
      const pages = [...path, ...siblings, ...kids.map(k => (k.id === 'k00' ? { ...k, childCount: level.length } : k))];
      const before = focused(pages, ['parent']);
      const after = focused([...pages, ...children], ['parent', 'k00']);
      expect(before.positions.has('grand')).toBe(true);
      for (const { id } of before.graph.pages.filter(p => !isChildPlaceholder(p))) {
        expect(after.positions.get(id), id).toEqual(before.positions.get(id));
      }
    });

    it.each([
      ['48 pages', plain(48)],
      ['five scopes of different types', mixedScopes(5)],
      ['eight scopes of different types', mixedScopes(8)],
    ])('keeps the pages the focus links to where they were once a child loads %s', (_, level) => {
      const links = Array.from({ length: 5 }, (_, index) => page(`link${index}`, 'elsewhere'));
      const pages = [...path, ...siblings, ...kids.map(k => (k.id === 'k00' ? { ...k, childCount: level.length } : k))];
      const draw = (children: KnowledgePagePayload[], loaded: string[]) => {
        const loadedParents = new Set(['', 'great', 'grand', 'parent', 'focus', ...loaded]);
        const graph = lazyGraph({ ...base, pages: [...pages, ...children], loadedParents, focusId: 'focus' });
        const shown = [...graph.pages, ...links];
        return { shown, ...laidOut(shown, 'focus', new Set(links.map(link => link.id))) };
      };
      const before = draw([], []);
      const after = draw(under(level, 'k00'), ['k00']);
      for (const { id } of before.shown.filter(p => !isChildPlaceholder(p))) {
        expect(after.positions.get(id), id).toEqual(before.positions.get(id));
      }
    });

    it('draws the path up where it was once the siblings load', () => {
      const before = focused([...path, ...kids], []);
      const after = focused([...path, ...kids, ...siblings], ['parent']);
      for (const id of ['great', 'grand', 'parent', 'focus', ...kids.map(k => k.id)]) {
        expect(after.positions.get(id), id).toEqual(before.positions.get(id));
      }
    });
  });

  describe('with six scopes already shown under a later page', () => {
    const scopesUnder = (parent: string) =>
      mixedScopes(6).map(scope => ({ ...scope, id: `${parent}-${scope.id}`, parentId: parent }));
    const top = page('top', null, { address: 'org:acme', childCount: 5 });
    const level = (parent: string) =>
      ['a', 'b', 'c', 'd', 'e'].map(id => page(id, parent, { childCount: id === 'a' || id === 'd' ? 6 : 0 }));

    it.each([
      ['nothing focused', null, [top, ...level('top')]],
      ['a page focused', 'focus', [top, page('focus', 'top', { childCount: 5 }), ...level('focus')]],
    ])('draws every page where it was once an earlier page loads six more, with %s', (_, focusId, around) => {
      const draw = (loaded: string[]) => {
        const loadedParents = new Set(['', 'top', 'focus', ...loaded]);
        const graph = lazyGraph({
          ...base,
          pages: [...around, ...loaded.flatMap(scopesUnder)],
          loadedParents,
          focusId,
        });
        return { graph, ...laidOut(graph.pages, graph.hub) };
      };
      const before = draw(['d']);
      const after = draw(['a', 'd']);
      expect(before.positions.has('d-s5')).toBe(true);
      expect(after.positions.has('a-s5')).toBe(true);
      for (const { id } of before.graph.pages.filter(p => !isChildPlaceholder(p))) {
        expect(after.positions.get(id), id).toEqual(before.positions.get(id));
      }
    });
  });
});
