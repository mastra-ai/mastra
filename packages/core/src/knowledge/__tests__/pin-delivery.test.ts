import { estimateTokenCount } from 'tokenx';
import { describe, expect, it, vi } from 'vitest';
import { setRunAgentScopes } from '../../agent/scopes';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { KnowledgeUnsupportedCapabilityError } from '../../storage/domains/knowledge';
import type { KnowledgeStorage } from '../../storage/domains/knowledge';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';
import { OVERFLOW_NAMES, PIN_OVERFLOW_ID, PIN_TRUNCATION_MARKER } from '../pinned';

const scopes = {
  ...knowledgeMemoryScopes(),
  'role:$orgId:$role': { pinnedContextPriority: 5 },
  'policy:$orgId': { access: [{ principal: 'org:$orgId', role: 'viewer' as const }] },
};
const host = { author: 'host' };

async function seed(stored: number, maxPins = 20, maxTokens = 2_000) {
  const store = new InMemoryStore();
  const knowledge = new Knowledge({ storage: store, scopes, tools: true, pinnedContext: { maxPins, maxTokens } });
  const storage = (await store.getStore('knowledge')) as KnowledgeStorage;
  const scope = async (address: string, declaration: string) =>
    (await storage.materializeScope({ address, declaration, name: address, provenance: host })).scope;
  const org = await scope('org:acme', 'org:$orgId');
  await scope('org:globex', 'org:$orgId');
  await scope('role:acme:vip', 'role:$orgId:$role');
  const names: { name: string; vip: boolean }[] = [];
  for (let i = 0; i < stored; i++) {
    const vip = i % 10 === 0;
    const name = `Pin ${String(i).padStart(3, '0')}`;
    // Unkeyed refs include generated UUIDs whose token cost varies with test file order.
    const page = await storage.createPage({
      parentId: org.id,
      key: `p${i}`,
      name,
      body: `Body of ${name}.`,
      provenance: host,
    });
    await storage.addPinAudience({
      pageId: page.id,
      audience: [vip ? 'role:acme:vip' : 'org:acme'],
      createdBy: 'host',
    });
    // Pins created in order, so later pins are newer.
    names.push({ name, vip });
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  const requestContext = new RequestContext();
  setRunAgentScopes(requestContext, ['org:acme', 'role:acme:vip']);
  const context = { requestContext, agent: { agentId: 'a', resourceId: 'u-1', threadId: 't-1' } };
  return { knowledge, storage, context, names };
}

const countCalls = (storage: KnowledgeStorage) => {
  const calls: string[] = [];
  for (const method of [
    'getPage',
    'getPages',
    'getPageChains',
    'getPageByPath',
    'getScopesByAddress',
    'listPins',
    'listPinsByTier',
    'countNotes',
  ] as const) {
    const original = storage[method]!.bind(storage) as (...args: unknown[]) => unknown;
    vi.spyOn(storage, method).mockImplementation(((...args: unknown[]) => {
      calls.push(method);
      return original(...args);
    }) as never);
  }
  return calls;
};

describe('Knowledge pin delivery cost', () => {
  it('delivers 200 stored pins with a fixed handful of store calls, in priority then recency order', async () => {
    const { knowledge, storage, context, names } = await seed(200);
    const calls = countCalls(storage);
    const pins = await knowledge.__deliveredPins(context as never);

    // One ranked listing over every pinnedContextPriority tier the run holds (role, thread, resource, org)
    // with its count, one batched page fetch, one batched note count, and one batched ancestor fetch
    // above the pins (here only their scope pages); never a page read per pin (run start may read scope
    // pages; that is checked below by comparing with a run that has few pins).
    expect(
      calls.filter(call => ['listPins', 'listPinsByTier', 'getPages', 'getPageChains', 'countNotes'].includes(call)),
    ).toEqual(['listPinsByTier', 'getPages', 'countNotes', 'getPageChains']);
    // And the same store calls as a run with a handful of pins.
    const few = await seed(25);
    const fewCalls = countCalls(few.storage);
    await few.knowledge.__deliveredPins(few.context as never);
    expect(calls).toEqual(fewCalls);

    const expected = [...names.filter(n => n.vip).reverse(), ...names.filter(n => !n.vip).reverse()].map(n => n.name);
    const delivered = pins.filter(pin => pin.id !== PIN_OVERFLOW_ID);
    expect(delivered.map(pin => pin.text.split(' (')[0])).toEqual(expected.slice(0, 20));
    // Display fields for UIs; the overflow entry has neither.
    expect(delivered.map(pin => [pin.name, pin.scope])).toEqual(expected.slice(0, 20).map(name => [name, 'org:acme']));

    const overflow = pins.find(pin => pin.id === PIN_OVERFLOW_ID)!;
    expect(overflow).not.toHaveProperty('name');
    expect(overflow).not.toHaveProperty('scope');
    expect(overflow.text).toBe(
      `Also pinned (open with knowledge_read): ${expected.slice(20, 20 + OVERFLOW_NAMES).join(', ')}, …and ${
        200 - 20 - OVERFLOW_NAMES
      } more`,
    );
  });

  // Five pins leave room for four names. A sixth leaves room only for the compact count.
  it.each([
    {
      maxPins: 5,
      overflow: 'Also pinned (open with knowledge_read): Pin 000, Pin 059, Pin 058, Pin 057, …and 51 more',
    },
    { maxPins: 20, overflow: '54 more pinned' },
  ])('keeps the overflow line inside the token budget with maxPins=$maxPins', async ({ maxPins, overflow }) => {
    const { knowledge, context } = await seed(60, maxPins, 120);
    const pins = await knowledge.__deliveredPins(context as never);
    expect(estimateTokenCount(pins.map(pin => pin.text).join(''))).toBeLessThanOrEqual(120);
    expect(pins.at(-1)).toEqual({ id: PIN_OVERFLOW_ID, text: overflow });
  });

  it('says nothing about overflow when every stored pin fits', async () => {
    const { knowledge, context } = await seed(5);
    const pins = await knowledge.__deliveredPins(context as never);
    expect(pins).toHaveLength(5);
    expect(pins.some(pin => pin.id === PIN_OVERFLOW_ID)).toBe(false);
  });

  // r92: a pinned entry gave the model no way to tell the page had notes, or where to read them.
  it('names each pinned page by its key path and counts the notes the run can see', async () => {
    const { knowledge, storage, context } = await seed(0);
    const org = (await storage.getScopesByAddress(['org:acme']))[0]!;
    const globex = (await storage.getScopesByAddress(['org:globex']))[0]!;
    const policies = await storage.createPage({
      parentId: org.id,
      key: 'policies',
      name: 'Policies',
      provenance: host,
    });
    const refund = await storage.createPage({
      parentId: policies.id,
      key: 'refund',
      name: 'Refund Policy',
      body: 'Full refund within 30 days.',
      provenance: host,
    });
    const loose = await storage.createPage({ parentId: org.id, name: 'Loose', body: 'No key here.', provenance: host });
    const note = (text: string, stamp: string) =>
      storage.addNote({ pageId: refund.id, text, stampScopeIds: [stamp], mentions: [], provenance: host });
    await note('Holiday exception: refundable until January 31.', org.id);
    await note('Retired tier 2 queue.', org.id);
    await note('Globex only.', globex.id);
    for (const page of [refund, loose]) {
      await storage.addPinAudience({ pageId: page.id, audience: ['org:acme'], createdBy: 'host' });
    }

    const pins = await knowledge.__deliveredPins(context as never);
    expect(pins.map(pin => pin.text).sort()).toEqual([
      `Loose (${loose.id}, v${loose.version}, no notes): No key here.`,
      `Refund Policy (org:acme#policies/refund, v${refund.version}, 2 notes): Full refund within 30 days.`,
    ]);

    // r92: the version lets an agent edit a pinned page without reading it first; an edit changes the entry.
    const edited = await storage.updatePage({
      id: refund.id,
      expectedVersion: refund.version,
      body: 'Full refund within 45 days.',
      provenance: host,
    });
    expect(edited.version).toBe(refund.version + 1);
    const after = await knowledge.__deliveredPins(context as never);
    expect(after.find(pin => pin.id === refund.id)!.text).toBe(
      `Refund Policy (org:acme#policies/refund, v${edited.version}, 2 notes): Full refund within 45 days.`,
    );
  });
  // An adapter older than countNotes must not cost the pins; nor may a failed count while the tree walk
  // is still waiting on the store (that rejection used to go unhandled).
  it.each([
    ['is not supported by the adapter', () => new KnowledgeUnsupportedCapabilityError('countNotes')],
    ['fails', () => new Error('count failed')],
  ])('delivers pins without a note count when counting notes %s', async (_, error) => {
    const { knowledge, storage, context } = await seed(0);
    const org = (await storage.getScopesByAddress(['org:acme']))[0]!;
    const policies = await storage.createPage({
      parentId: org.id,
      key: 'policies',
      name: 'Policies',
      provenance: host,
    });
    const refund = await storage.createPage({
      parentId: policies.id,
      key: 'refund',
      name: 'Refund Policy',
      body: 'Full refund within 30 days.',
      provenance: host,
    });
    await storage.addPinAudience({ pageId: refund.id, audience: ['org:acme'], createdBy: 'host' });
    vi.spyOn(storage, 'countNotes').mockImplementation(() => Promise.reject(error()));
    const getPages = storage.getPages.bind(storage);
    vi.spyOn(storage, 'getPages').mockImplementation(async args => {
      await new Promise(resolve => setTimeout(resolve, 20));
      return getPages(args);
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const pins = await knowledge.__deliveredPins(context as never);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(pins.map(pin => pin.text)).toEqual([
        `Refund Policy (org:acme#policies/refund, v${refund.version}): Full refund within 30 days.`,
      ]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('Knowledge pin text under pressure', () => {
  it.each([
    { scenario: 'long then short', sizes: [700, 1] },
    { scenario: 'two long', sizes: [700, 700] },
    { scenario: 'short then long with overflow', sizes: [1, 700, 700], maxPins: 2 },
    { scenario: 'long labels in a tight budget', sizes: [700, 700, 700], longNames: true, maxTokens: 120 },
    { scenario: 'many long', sizes: Array<number>(30).fill(700) },
    { scenario: 'configured page and listing before stored pins', sizes: [700, 1], config: true },
  ])('keeps body text in priority order: $scenario', async ({ sizes, maxPins, config, longNames, maxTokens = 500 }) => {
    const storage = new InMemoryStore();
    const knowledge = new Knowledge({
      storage,
      scopes: {
        ...scopes,
        'org:$orgId': {
          ...knowledgeMemoryScopes()['org:$orgId'],
          pinnedContext: config ? ['org:$orgId#guide', { list: 'org:$orgId' }] : [],
        },
      },
      pinnedContext: { maxPins, maxTokens },
    });
    const pages = (await storage.getStore('knowledge'))!;
    const { scope } = await pages.materializeScope({
      address: 'org:acme',
      declaration: 'org:$orgId',
      name: 'Org',
      provenance: host,
    });
    if (config)
      await pages.createPage({
        parentId: scope.id,
        key: 'guide',
        name: 'Guide',
        body: 'Important guidance.',
        provenance: host,
      });
    for (const [i, size] of sizes.entries()) {
      const page = await pages.createPage({
        parentId: scope.id,
        key: `page${i}`,
        name: `Page ${i}` + (longNames ? ' label'.repeat(40) : ''),
        body: `Instruction ${i}. ` + 'word '.repeat(size),
        provenance: host,
      });
      await pages.addPinAudience({
        pageId: page.id,
        audience: [i === 0 ? 'role:acme:vip' : 'org:acme'],
        createdBy: 'host',
      });
    }
    const pins = await knowledge.getPinnedContext({ principals: ['org:acme', 'role:acme:vip'], read: true });
    expect(pins.reduce((sum, pin) => sum + estimateTokenCount(pin.text), 0)).toBeLessThanOrEqual(maxTokens);
    if (config) {
      expect(pins[0]?.text).toContain('Important guidance');
      expect(pins[1]?.text).toContain('Pages under Org');
    }
    const stored = pins.slice(config ? 2 : 0).filter(pin => pin.id !== PIN_OVERFLOW_ID);
    expect(stored[0]?.text).toContain('Instruction 0.');
    if (longNames) expect(stored[0]?.text).toContain('org:acme#page0');
    expect(stored.length).toBeGreaterThanOrEqual(2);
    for (const pin of stored) expect(pin.text).toContain('Instruction');
    if (sizes.length === 2) expect(stored[1]?.text).toContain('Instruction 1.');
    if (sizes.length > 2) expect(pins.at(-1)?.id).toBe(PIN_OVERFLOW_ID);
  });
});

describe('configured pin reservations', () => {
  async function context(maxTokens: number, list = false) {
    const storage = new InMemoryStore();
    const knowledge = new Knowledge({
      storage,
      scopes: {
        ...scopes,
        'org:$orgId': {
          ...knowledgeMemoryScopes()['org:$orgId'],
          pinnedContext: list ? [{ list: 'org:$orgId' }] : ['org:$orgId#guide'],
        },
      },
      pinnedContext: { maxPins: 2, maxTokens },
    });
    const pages = (await storage.getStore('knowledge'))!;
    const { scope } = await pages.materializeScope({
      address: 'org:acme',
      declaration: 'org:$orgId',
      name: 'Org',
      provenance: host,
    });
    await pages.createPage({
      parentId: scope.id,
      key: 'guide',
      name: 'A guide' + ' label'.repeat(60),
      body: 'word '.repeat(280) + 'End of guide.',
      provenance: host,
    });
    for (const key of ['first', 'second']) {
      const page = await pages.createPage({
        parentId: scope.id,
        key,
        name: key,
        body: 'Stored text. '.repeat(500),
        provenance: host,
      });
      await pages.addPinAudience({ pageId: page.id, audience: ['org:acme'], createdBy: 'host' });
    }
    const pins = await knowledge.getPinnedContext({ principals: ['org:acme'], read: true });
    const charged = pins.length === 2 && pins[1]?.text === '2 more pinned' ? pins.slice(0, 1) : pins;
    expect(charged.reduce((sum, pin) => sum + estimateTokenCount(pin.text), 0)).toBeLessThanOrEqual(maxTokens);
    return pins;
  }
  it('keeps a configured page whole before giving spare room to stored pins', async () => {
    const pins = await context(500);
    expect(pins[0]?.text).toContain('End of guide.');
    expect(pins[1]?.text).toContain('Stored text.');
  });
  it('keeps the listing pointer when even its first line is too long', async () => {
    const pins = await context(70, true);
    expect(pins[0]?.text).toContain('knowledge_list from: "org:acme"');
  });
  it('excludes stored text when the configured guide alone exceeds the budget', async () => {
    const pins = await context(100);
    expect(pins.at(-1)?.id).toBe(PIN_OVERFLOW_ID);
    expect(pins).toHaveLength(2);
    expect(pins[1]?.text).toMatch(/2 more|first.*second|second.*first/);
  });
});

describe('configured and stored pin budgets', () => {
  async function fixture(words: number[], list: boolean, stored: number[]) {
    const storage = new InMemoryStore();
    const pages = (await storage.getStore('knowledge'))!;
    const { scope } = await pages.materializeScope({
      address: 'org:acme',
      declaration: 'org:$orgId',
      name: 'Org',
      provenance: host,
    });
    const ids: string[] = [];
    for (const [i, size] of [...words, ...stored].entries()) {
      const page = await pages.createPage({
        parentId: scope.id,
        key: `p${i}`,
        name: `Pin${i}` + (size > 100 ? ' label'.repeat(35) : ''),
        body: `Text${i} ` + 'word '.repeat(size),
        provenance: host,
      });
      if (i >= words.length) ids.push(page.id);
    }
    const config = [...words.map((_, i) => `org:$orgId#p${i}`), ...(list ? [{ list: 'org:$orgId' }] : [])];
    const read = (maxTokens: number) =>
      new Knowledge({
        storage,
        scopes: { ...scopes, 'org:$orgId': { ...knowledgeMemoryScopes()['org:$orgId'], pinnedContext: config } },
        pinnedContext: { maxTokens },
      }).getPinnedContext({ principals: ['org:acme'], read: true });
    const whole = await read(20000);
    for (const pageId of ids) await pages.addPinAudience({ pageId, audience: ['org:acme'], createdBy: 'host' });
    return { whole, read };
  }
  const cost = (pins: { text: string }[]) => pins.reduce((sum, p) => sum + estimateTokenCount(p.text), 0);
  it.each([{ words: [] }, { words: [340, 80] }])(
    'keeps fitting configured entries intact even when only the count can overflow: %j',
    async ({ words }) => {
      const { whole, read } = await fixture(words, !words.length, [700, 700]);
      const pins = await read(cost(whole) + 1);
      expect(pins.slice(0, -1).map(p => p.text)).toEqual(whole.map(p => p.text));
      expect(pins.at(-1)?.text).toBe('2 more pinned');
    },
  );
  it('shares only between configured entries when they exceed the budget', async () => {
    const { read } = await fixture([800, 700], false, Array<number>(8).fill(600));
    const pins = await read(500);
    expect(pins).toHaveLength(3);
    for (const pin of pins.slice(0, 2)) expect(estimateTokenCount(pin.text)).toBeGreaterThan(240);
    expect(pins[2]?.text).toBe('8 more pinned');
  });
  it.each([{ words: [80, 800] }, { words: [800, 80] }])(
    'gives unused space to the longer configured page in either order: %j',
    async ({ words }) => {
      const { whole, read } = await fixture(words, false, [600]);
      const pins = await read(500);
      const short = words.indexOf(80);
      expect(pins[short]?.text).toBe(whole[short]?.text);
      expect(pins[1 - short]?.text).toContain(`org:acme#p${1 - short}`);
      expect(cost(pins.slice(0, 2))).toBeGreaterThan(490);
      expect(cost(pins.slice(0, 2))).toBeLessThanOrEqual(500);
      expect(pins).toHaveLength(3);
      expect(pins[2]?.id).toBe(PIN_OVERFLOW_ID);
    },
  );
  it('splits spare space between two cut configured pages, not stored pins', async () => {
    const { whole, read } = await fixture([800, 80, 700], false, [20]);
    const pins = await read(500);
    expect(pins[1]?.text).toBe(whole[1]?.text);
    const share = Math.floor((500 - cost([whole[1]!])) / 2);
    for (const i of [0, 2]) expect(cost([pins[i]!])).toBeGreaterThan(share - 5);
    expect(cost(pins.slice(0, 3))).toBeLessThanOrEqual(500);
    expect(pins).toHaveLength(4);
    expect(pins[3]?.id).toBe(PIN_OVERFLOW_ID);
  });
  it('preserves rank, refs and omitted counts across seeded mixed budgets', async () => {
    let seed = 71423;
    const roll = (n: number) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n;
    for (let trial = 0; trial < 32; trial++) {
      const sizes = (n: number) => Array.from({ length: n }, () => [1, 15, 210, 810][roll(4)]!);
      const words = sizes(roll(3));
      const stored = sizes(2 + roll(7));
      const { whole, read } = await fixture(words, trial % 2 === 0, stored);
      const all = await read(20000);
      const budget = 160 + roll(600);
      const pins = await read(budget);
      const summary = pins.find(p => p.id === PIN_OVERFLOW_ID)?.text;
      const entries = pins.filter(p => p.id !== PIN_OVERFLOW_ID);
      expect(entries.map(p => p.id)).toEqual(all.slice(0, entries.length).map(p => p.id));
      if (cost(whole) <= budget)
        expect(entries.slice(0, whole.length).map(p => p.text)).toEqual(whole.map(p => p.text));
      else {
        expect(entries).toHaveLength(whole.length);
        // Listings stop at whole lines. A cut page can use any remaining room.
        if (entries.slice(0, words.length).some((pin, i) => pin.text !== whole[i]!.text)) {
          expect(budget - cost(entries)).toBeLessThanOrEqual(
            estimateTokenCount(PIN_TRUNCATION_MARKER) + entries.length,
          );
        }
      }
      expect(cost(entries)).toBeLessThanOrEqual(budget);
      if (cost(pins) > budget) {
        expect(entries).toHaveLength(whole.length);
        expect(summary).toBe(`${stored.length} more pinned`);
      }
      const omitted = all.slice(entries.length);
      const named = omitted.filter(p => summary?.includes(p.name!));
      expect(named.length + Number(summary?.match(/(\d+) more/)?.[1] ?? 0)).toBe(omitted.length);
      for (const [i, pin] of entries.entries()) {
        if (pin.text === all[i]!.text || pin.text.includes('knowledge_list')) continue;
        expect(pin.text).toContain(all[i]!.text.match(/org:acme#p\d+/)![0]);
        if (i >= whole.length) {
          for (const later of entries.slice(i + 1)) expect(cost([later])).toBeLessThanOrEqual(52);
        }
      }
    }
  });
});
