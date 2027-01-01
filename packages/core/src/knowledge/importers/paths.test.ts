import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryStore } from '../../storage';
import { MAX_KNOWLEDGE_PAGE_LINK_REF_LENGTH } from '../../storage/domains/knowledge';
import { Knowledge, createKnowledgeImporterHost } from '../index';
import { KnowledgeImporter } from './define';
import type { KnowledgeImporterContext } from './define';
import { knowledgeImporterFlushDigest, parseKnowledgeImporterFlushBody } from './host';
import { knowledgeImportItemProblem } from './sink';
import type { KnowledgeImporterOp, KnowledgeImportItem } from './types';

/** Path placement: the `path` field reaches the host, and items it can't place are refused. */

const item = (fields: Partial<KnowledgeImportItem> & { sourceId: string }): KnowledgeImportItem => ({
  title: fields.sourceId.toUpperCase(),
  body: `body of ${fields.sourceId}`,
  ...fields,
});

function setup() {
  let ops: KnowledgeImporterOp[] = [];
  const knowledge = new Knowledge({
    storage: new InMemoryStore(),
    scopes: { 'docs:$orgId': {} },
    importers: [
      new (class extends KnowledgeImporter({ id: 'notes', label: 'Notes' }) {
        async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
          for (const op of ops) {
            if (op.op === 'upsert') await ctx.items.upsert(op.item);
            else if (op.op === 'declare') await ctx.items.declare(op.item);
            else await ctx.items.remove(op.sourceId);
          }
        }
      })({ id: 'b1', target: 'docs:acme#notion' }),
    ],
  });
  const run = (next: KnowledgeImporterOp[]) => {
    ops = next;
    return knowledge.importers!.run('b1');
  };
  const page = async (path: string) => {
    const storage = await knowledge.getStorage();
    const [scope] = await storage.getScopesByAddress(['docs:acme']);
    return scope ? storage.getPageByPath({ scopeId: scope.id, path: path.split('/'), read: 'all' }) : null;
  };
  return { knowledge, run, page };
}

/** The in-memory store can re-key pages; hide that to stand in for MySQL and MongoDB. */
async function withoutRekey(knowledge: Knowledge) {
  const storage = await knowledge.getStorage();
  const capabilities = storage.getCapabilities();
  vi.spyOn(Object.getPrototypeOf(storage), 'getCapabilities').mockReturnValue({
    ...capabilities,
    supportsPageRekey: false,
  });
}

describe('importer item paths', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('carries path through the flush body and its digest', async () => {
    const at = (path: string[]): { ops: KnowledgeImporterOp[] } => ({
      ops: [{ op: 'upsert', item: { ...item({ sourceId: 'a' }), path } }],
    });
    const body = at(['agents', 'tools']);
    expect(parseKnowledgeImporterFlushBody(body).ops[0]).toEqual(body.ops[0]);
    // A resend with another path is another flush, not a replay of this one.
    expect(await knowledgeImporterFlushDigest(at(['agents', 'tools']))).toBe(await knowledgeImporterFlushDigest(body));
    expect(await knowledgeImporterFlushDigest(at(['agents', 'tool']))).not.toBe(
      await knowledgeImporterFlushDigest(body),
    );
    // Empty arrays and segments parse; the sink refuses them per op.
    expect(() =>
      parseKnowledgeImporterFlushBody({ ops: [{ op: 'declare', item: { sourceId: 'a', title: 'A', path: [''] } }] }),
    ).not.toThrow();
  });

  it.each([
    ['a string path', 'agents/tools'],
    ['a non-string segment', ['agents', 3]],
    ['a sparse path', Array<string>(1)],
  ])('refuses %s in the flush body', (_name, path) => {
    expect(() =>
      parseKnowledgeImporterFlushBody({ ops: [{ op: 'declare', item: { sourceId: 'a', title: 'A', path } }] }),
    ).toThrow(TypeError);
  });

  it.each([
    ['path with parent', { path: ['a'], parent: 'p' }, /parent/],
    ['path with fallbackParent', { path: ['a'], fallbackParent: 'p' }, /parent/],
    ['an empty path', { path: [] }, /at least one segment/],
    ['an empty segment', { path: ['a', ''] }, /must not be empty/],
    ['a blank segment', { path: [' ', 'a'] }, /must not be empty or blank/],
    ['a reserved sourceId', { sourceId: '~path:a' }, /must not start with "~path:"/],
    ['a reserved sourceId with a path', { sourceId: '~path:a', path: ['a'] }, /must not start/],
    ['a path deeper than ten levels', { path: Array.from({ length: 10 }, (_, i) => `s${i}`) }, /10 levels/],
  ])('finds %s unplaceable', (_name, fields, problem) => {
    expect(knowledgeImportItemProblem({ sourceId: 'x', title: 'X', ...fields }, 1)).toMatch(problem);
  });

  it('checks the key length on the encoded segment, which can be three times longer', () => {
    // `/#%:~` each encode as `~HH`: 171 of them is 513 characters of key from 171 of segment.
    const encodesLong = '/#%:~'.repeat(35).slice(0, 171);
    expect(encodesLong.length).toBeLessThan(MAX_KNOWLEDGE_PAGE_LINK_REF_LENGTH);
    expect(knowledgeImportItemProblem({ sourceId: 'x', title: 'X', path: [encodesLong] }, 1)).toMatch(/512/);
    expect(knowledgeImportItemProblem({ sourceId: 'x', title: 'X', path: [encodesLong.slice(1)] }, 1)).toBeNull();
    expect(knowledgeImportItemProblem({ sourceId: 'x', title: 'X', path: ['a'.repeat(512)] }, 1)).toBeNull();
    expect(knowledgeImportItemProblem({ sourceId: 'x', title: 'X', path: ['a'.repeat(513)] }, 1)).toMatch(/512/);
  });

  it('allows the deepest path a page can sit at, and items without a path', () => {
    const nine = Array.from({ length: 9 }, (_, i) => `s${i}`);
    expect(knowledgeImportItemProblem({ sourceId: 'x', title: 'X', path: nine }, 1)).toBeNull();
    expect(knowledgeImportItemProblem({ sourceId: 'x', title: 'X', parent: 'p' }, 1)).toBeNull();
    expect(knowledgeImportItemProblem({ sourceId: 'x', title: 'X', path: ['a'], parent: null }, 1)).toBeNull();
  });

  it('uses the full source ID for blank sibling titles until a real title arrives', async () => {
    const { run, page } = setup();
    const person = (title: string) => item({ sourceId: 'slack:person:U1', parent: 'people', title });
    expect(
      await run([
        { op: 'upsert', item: item({ sourceId: 'people' }) },
        { op: 'upsert', item: person(' \t ') },
        { op: 'declare', item: { sourceId: 'slack:person:U2', parent: 'people', title: '' } },
      ]),
    ).toMatchObject({ outcome: 'succeeded' });
    const path = 'notion/people/slack~3Aperson~3AU1';
    const first = await page(path);
    expect(first?.name).toBe('slack:person:U1');
    expect((await page('notion/people/slack~3Aperson~3AU2'))?.name).toBe('slack:person:U2');
    await run([{ op: 'upsert', item: person('  Alice  ') }]);
    expect(await page(path)).toMatchObject({ id: first!.id, name: '  Alice  ' });
    await run([{ op: 'upsert', item: { ...person('\u00a0'), body: 'new text' } }]);
    expect(await page(path)).toMatchObject({ id: first!.id, name: '  Alice  ', body: 'new text' });
  });

  it('keeps existing names on blank project renames and path adoption', async () => {
    const { knowledge, run, page } = setup();
    await run([{ op: 'upsert', item: item({ sourceId: 'apollo', title: 'Apollo' }) }]);
    await knowledge.upsertPage({ scope: 'docs:acme', path: 'notion/manual', name: 'Original' });
    expect(
      await run([
        { op: 'upsert', item: item({ sourceId: 'apollo', title: '', body: 'Updated' }) },
        { op: 'upsert', item: item({ sourceId: 'remote', path: ['manual'], title: ' ' }) },
      ]),
    ).toMatchObject({ outcome: 'succeeded' });
    expect(await page('notion/apollo')).toMatchObject({ name: 'Apollo', body: 'Updated' });
    expect((await page('notion/manual'))?.name).toBe('Original');
  });

  it('keeps a URL source ID intact when the title is blank', async () => {
    const { run, page } = setup();
    const sourceId = 'http://localhost:3000/docs';
    await run([{ op: 'upsert', item: item({ sourceId, title: '' }) }]);
    expect((await page('notion/http~3A~2F~2Flocalhost~3A3000~2Fdocs'))?.name).toBe(sourceId);
  });

  it('uses the issue number when a blank item ends its path with that number', async () => {
    const { run, page } = setup();
    await run([{ op: 'upsert', item: item({ sourceId: 'linear:issue:a', path: ['issues', 'ENG-42'], title: ' ' }) }]);
    expect((await page('notion/issues/ENG-42'))?.name).toBe('ENG-42');
  });

  it('uses the raw path leaf or key before encoding, not the source id', async () => {
    const { run, page } = setup();
    await run([
      { op: 'upsert', item: item({ sourceId: 'a', path: ['projects', 'ENG/2'], title: '' }) },
      { op: 'upsert', item: item({ sourceId: 'b', key: 'project:ENG-3', title: ' ' }) },
    ]);
    expect((await page('notion/projects/ENG~2F2'))?.name).toBe('ENG/2');
    expect((await page('notion/project~3AENG-3'))?.name).toBe('project:ENG-3');
  });

  it('refuses path items invalid on a store without page re-key, warns once per run, and lands the rest', async () => {
    const { knowledge, run, page } = setup();
    await withoutRekey(knowledge);
    const warn = vi.spyOn((knowledge as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn');
    const receipt = await run([
      { op: 'upsert', item: item({ sourceId: 'kept' }) },
      { op: 'upsert', item: item({ sourceId: 'p1', path: ['agents'] }) },
      { op: 'declare', item: { sourceId: 'p2', title: 'P2', path: ['agents', 'tools'] } },
      { op: 'upsert', item: item({ sourceId: 'bad', path: [] }) },
      { op: 'upsert', item: item({ sourceId: '~path:agents' }) },
      { op: 'remove', sourceId: '~path:agents' },
    ]);
    expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { created: 1, refused: 4 } });
    expect((await page('notion/kept'))?.body).toBe('body of kept');
    expect(await page('notion/agents')).toBeNull();
    expect(await page('notion/p1')).toBeNull();
    const pathWarnings = warn.mock.calls.filter(([message]) => /placed by path/.test(String(message)));
    expect(pathWarnings).toHaveLength(1);
    expect(String(pathWarnings[0]![0])).toMatch(/supports page re-key; InMemoryKnowledgeStorage does not/);
  });

  it('warns only for a flush that commits', async () => {
    const { knowledge, run } = setup();
    await withoutRekey(knowledge);
    const warn = vi.spyOn((knowledge as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn');
    const storage = await knowledge.getStorage();
    // Every save of this run's flush rolls back after the sink refused its path item.
    vi.spyOn(Object.getPrototypeOf(storage.importers!), 'recordFlush').mockRejectedValue(new Error('disk full'));
    const receipt = await run([{ op: 'declare', item: { sourceId: 'p', title: 'P', path: ['p'] } }]);
    expect(receipt.outcome).toBe('failed');
    expect(warn.mock.calls.filter(([message]) => /placed by path/.test(String(message)))).toHaveLength(0);
  });

  it('keeps the warning marker of a stale run when the start that would end it rolls back', async () => {
    const { knowledge } = setup();
    await withoutRekey(knowledge);
    const warn = vi.spyOn((knowledge as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn');
    const pathWarnings = () => warn.mock.calls.filter(([message]) => /placed by path/.test(String(message)));
    const host = createKnowledgeImporterHost(knowledge, {
      bindings: [{ id: 'b2', importer: 'notes', target: 'docs:acme#notion', settings: {}, credentials: {} }],
      staleRunAfterMs: 20,
    });
    const flushAt = async (runId: string, generation: number, seq: number, sourceId: string) => {
      const ops: KnowledgeImporterOp[] = [{ op: 'declare', item: { sourceId, title: sourceId, path: [sourceId] } }];
      return host.flush({ runId, generation, seq, digest: await knowledgeImporterFlushDigest({ ops }), ops });
    };
    const started = await host.startRun('b2');
    if (started.status !== 'started') throw new Error(`not started: ${started.status}`);
    await flushAt(started.runId, started.generation, 1, 'p1');
    expect(pathWarnings()).toHaveLength(1);
    await new Promise(resolve => setTimeout(resolve, 40));
    // The next start ends the stale run inside its transaction, then fails, so the run stays live.
    const storage = await knowledge.getStorage();
    vi.spyOn(Object.getPrototypeOf(storage.importers!), 'startRun').mockRejectedValueOnce(new Error('disk full'));
    await expect(host.startRun('b2')).rejects.toThrow();
    expect(await storage.importers!.getRun(started.runId)).toMatchObject({ status: 'running' });
    await flushAt(started.runId, started.generation, 2, 'p2');
    expect(pathWarnings()).toHaveLength(1);
  });

  it('warns once for a run whose path items span several flushes', async () => {
    const { knowledge, run } = setup();
    await withoutRekey(knowledge);
    const warn = vi.spyOn((knowledge as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn');
    // 250 ops is two flushes at the runner's default buffer of 200.
    const ops = Array.from(
      { length: 250 },
      (_, i): KnowledgeImporterOp => ({
        op: 'declare',
        item: { sourceId: `p${i}`, title: `P${i}`, path: [`p${i}`] },
      }),
    );
    expect(await run(ops)).toMatchObject({ outcome: 'succeeded', counts: { refused: 250 } });
    expect(warn.mock.calls.filter(([message]) => /placed by path/.test(String(message)))).toHaveLength(1);
    await run(ops.slice(0, 1));
    expect(warn.mock.calls.filter(([message]) => /placed by path/.test(String(message)))).toHaveLength(2);
  });

  it('places path items without the re-key warning on the in-memory store, which can re-key', async () => {
    const { knowledge, run, page } = setup();
    expect((await knowledge.getStorage()).getCapabilities().supportsPageRekey).toBe(true);
    const warn = vi.spyOn((knowledge as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn');
    const receipt = await run([{ op: 'upsert', item: item({ sourceId: 'p1', path: ['agents'] }) }]);
    expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { created: 1, refused: 0 } });
    expect((await page('notion/agents'))?.body).toBe('body of p1');
    expect(await page('notion/p1')).toBeNull();
    expect(warn.mock.calls.some(([message]) => /placed by path/.test(String(message)))).toBe(false);
  });

  it('does not warn about re-key when only malformed path items were refused', async () => {
    const { knowledge, run } = setup();
    // Without re-key too: the warning is for valid path items the store can't place.
    await withoutRekey(knowledge);
    const warn = vi.spyOn((knowledge as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn');
    const receipt = await run([{ op: 'upsert', item: item({ sourceId: 'bad', path: ['a'], parent: 'x' }) }]);
    expect(receipt).toMatchObject({ outcome: 'succeeded', counts: { refused: 1 } });
    expect(warn.mock.calls.some(([message]) => /placed by path/.test(String(message)))).toBe(false);
  });
});
