/**
 * Replays a frozen importer crawl (flush requests captured from a real `SiteCrawlImporter` run) twice
 * against PostgreSQL: once saving in batches, once item by item as before batching. It asserts the
 * batched flushes stay under the statement and time budgets with no fallback, and that both leave
 * byte-identical tables once ids and timestamps are mapped to stable labels.
 *
 * By default it replays `fixtures/importer-crawl-docs-5x4.json`: the first four 5-page flushes of a
 * crawl of mastra.ai/docs, and the same 20 pages joined into one flush. That 20-page shape is a single
 * flush built from those four, not a 20-page capture. Larger captures and timings are opt-in:
 *   KNOWLEDGE_IMPORTER_CORPUS=a.json,b.json   flush lists ([{ ops, state }]) to replay instead; unset or
 *                                             empty means the committed fixture
 *   KNOWLEDGE_REPLAY_PG_URL=postgres://…      e.g. through a latency proxy; also asserts the time budget
 *   KNOWLEDGE_REPLAY_OUT=results.json         per-flush statements and times
 *
 * Each shape is also replayed with its items placed by `path` instead of `parent`: the URL's path
 * segments, so `/docs/agents/tools` sits at `['docs', 'agents', 'tools']` under a folder the host makes
 * for `agents`. Those runs must settle with no moves, since every page lands at its place on its first
 * save.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Knowledge, KnowledgeImporter, knowledgeImporterFlushDigest } from '@mastra/core/knowledge';
import type {
  KnowledgeImporterContext,
  KnowledgeImporterFlushReceipt,
  KnowledgeImporterOp,
  KnowledgeImporterState,
} from '@mastra/core/knowledge';
import { KnowledgeTransactionDeadlineError } from '@mastra/core/storage';
import { Client, Pool } from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';

import { PgKnowledgeImporters } from './importers';

vi.setConfig({ testTimeout: 30 * 60_000, hookTimeout: 60_000 });

const fixture = fileURLToPath(new URL('./fixtures/importer-crawl-docs-5x4.json', import.meta.url));
const corpora = (process.env.KNOWLEDGE_IMPORTER_CORPUS || fixture).split(',').filter(Boolean);
/** Set for a run through a latency proxy, where timing decides where settle slices end. */
const timed = !!process.env.KNOWLEDGE_REPLAY_PG_URL;
const connectionString = process.env.KNOWLEDGE_REPLAY_PG_URL || process.env.KNOWLEDGE_PG_URL || defaultConnectionString;
const pool = new Pool({ connectionString });
// One additional query for the per-instance structural lock key.
const MAX_STATEMENTS = 60 + 1;
const MAX_MS = 3_000;
/** A whole request, settle slice included, through the proxy (plan v6, done-when 5). */
const MAX_REQUEST_MS = 5_000;

const schemas = new Set<string>();

afterAll(async () => {
  for (const schemaName of schemas) await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.end();
});

type CapturedFlush = { ops: KnowledgeImporterOp[]; state?: KnowledgeImporterState };
type Flushed = {
  seq: number;
  ops: number;
  /** Statements before the flush's settle slice started (all of them when it ran none). */
  statements: number;
  /** Statements of the settle slice: at most 60 and one a move, batched (plan v6, done-when 5). */
  settleStatements: number;
  /** Wall time of the whole flush request, and of its part before the settle slice. */
  ms: number;
  saveMs: number;
  receipt: KnowledgeImporterFlushReceipt;
};

class Crawl extends KnowledgeImporter({ id: 'site-crawl', label: 'Site crawl' }) {
  async import(_: KnowledgeImporterContext<Record<string, never>, never>) {}
}

/**
 * Runs `work` with the batch node writes and run-change records hidden, so the sink saves item by item.
 * Hiding `writeNodes` is what turns batching off (the sink's capability check needs it);
 * `recordRunChanges` is not part of that check, so hiding it alone would not switch paths, but with it
 * hidden too the run changes are recorded one by one, as before batching.
 */
async function itemByItem<T>(work: () => Promise<T>): Promise<T> {
  const proto = PgKnowledgeImporters.prototype as unknown as Record<string, unknown>;
  const hidden = ['writeNodes', 'recordRunChanges'].map(
    name => [name, Object.getOwnPropertyDescriptor(proto, name)] as const,
  );
  for (const [name] of hidden)
    Object.defineProperty(proto, name, { value: undefined, configurable: true, writable: true });
  try {
    return await work();
  } finally {
    for (const [name, own] of hidden) {
      if (own) Object.defineProperty(proto, name, own);
      else delete proto[name];
    }
  }
}

/** The same flushes with every item placed by its URL's path segments instead of by `parent`. */
function byPath(flushes: CapturedFlush[]): CapturedFlush[] {
  return flushes.map(flush => ({
    ...flush,
    ops: flush.ops.map(op => {
      if (op.op !== 'upsert') return op;
      const { parent: _, ...item } = op.item;
      return { ...op, item: { ...item, path: new URL(item.sourceId).pathname.split('/').filter(Boolean) } };
    }),
  }));
}

/** One run over the captured flushes, with empty settle flushes while a receipt is pending, as the runner sends. */
async function replay(
  schemaName: string,
  flushes: CapturedFlush[],
  options: { beforeSend?: (seq: number) => Promise<void>; warn?: (message: string) => void } = {},
) {
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.query(`CREATE SCHEMA "${schemaName}"`);
  schemas.add(schemaName);
  class ReplayKnowledge extends Knowledge {
    captureWarnings(handler: (message: string) => void) {
      vi.spyOn(this.logger, 'warn').mockImplementation(handler);
    }
  }
  const knowledge = new ReplayKnowledge({
    scopes: { 'docs:$orgId': {} },
    // Platform's Knowledge service setting.
    storage: new PostgresStore({ id: schemaName, pool, schemaName, transactionTimeoutHeadroomMs: 1_000 }),
    importers: [new Crawl({ id: 'crawl', target: 'docs:acme#site' })],
  });
  if (options.warn) knowledge.captureWarnings(options.warn);
  const host = knowledge.importers!.host;
  const started = await host.startRun('crawl');
  if (started.status !== 'started') throw new Error(`run did not start: ${started.status}`);
  let seq = 0;
  const send = async (flush: CapturedFlush): Promise<Flushed> => {
    await options.beforeSend?.(seq + 1);
    const query = vi.spyOn(Client.prototype, 'query');
    // The settle slice starts by listing the binding's unsettled nodes.
    let settleAt: number | undefined;
    let settleStartedAt: number | undefined;
    const listNodes = PgKnowledgeImporters.prototype.listNodes;
    const list = vi.spyOn(PgKnowledgeImporters.prototype, 'listNodes').mockImplementation(function (
      this: PgKnowledgeImporters,
      ...args: Parameters<typeof listNodes>
    ) {
      if (args[1]?.unsettled && settleAt === undefined) {
        settleAt = query.mock.calls.length;
        settleStartedAt = performance.now();
      }
      return listNodes.apply(this, args);
    });
    const at = performance.now();
    try {
      const receipt = await host.flush({
        runId: started.runId,
        generation: started.generation,
        seq: ++seq,
        digest: await knowledgeImporterFlushDigest(flush),
        ...flush,
      });
      const ms = performance.now() - at;
      const total = query.mock.calls.length;
      const statements = settleAt ?? total;
      const saveMs = (settleStartedAt ?? at + ms) - at;
      const structureLocks = query.mock.calls
        .slice(0, statements)
        .filter(call => String(call[0]).includes('pg_advisory_xact_lock_shared(hashtext($1)::bigint)'));
      expect(structureLocks).toHaveLength(1);
      return { seq, ops: flush.ops.length, statements, settleStatements: total - statements, ms, saveMs, receipt };
    } finally {
      query.mockRestore();
      list.mockRestore();
    }
  };
  const results: Flushed[] = [];
  for (const flush of flushes) {
    let last = await send(flush);
    results.push(last);
    for (let i = 0; last.receipt.pending && i < 100; i++) {
      last = await send({ ops: [] });
      results.push(last);
    }
    expect(last.receipt.pending).toBe(false);
  }
  const finished = await host.finishRun({
    runId: started.runId,
    generation: started.generation,
    outcome: 'succeeded',
    backlog: false,
    lastSeq: seq,
  });
  return { results, finished };
}

const DROPPED = new Set([
  'createdAt',
  'updatedAt',
  'created_at',
  'updated_at',
  'started_at',
  'completed_at',
  'heartbeat_at',
  'deadline_at',
  'first_write_at',
  'first_refused_at',
  'refused_at',
  'xact',
  'seq',
  'ord',
]);

/** Every Knowledge table, ids mapped to labels (pages by path), timestamps and sequence numbers dropped. */
async function dump(schemaName: string) {
  const table = async (name: string, orderBy: string) =>
    (await pool.query(`SELECT * FROM "${schemaName}"."mastra_knowledge_${name}" ORDER BY ${orderBy}`)).rows as Record<
      string,
      unknown
    >[];
  const pages = await table('pages', '"id"');
  const byId = new Map(pages.map(page => [page.id as string, page]));
  const labels = new Map<string, string>();
  const label = (id: string): string => {
    const known = labels.get(id);
    if (known) return known;
    const page = byId.get(id)!;
    const own = page.isScope ? `scope:${page.address}` : `${label(page.parentId as string)}/${page.key ?? page.name}`;
    labels.set(id, own);
    return own;
  };
  for (const page of pages) label(page.id as string);
  const notes = await table('notes', '"id"');
  for (const note of notes) labels.set(note.id as string, `note:${labels.get(note.pageId as string)}:${note.text}`);
  for (const run of await table('importer_runs', '"id"')) labels.set(run.id as string, 'RUN');
  const ids = new RegExp([...labels.keys()].map(id => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
  const norm = (rows: Record<string, unknown>[], keep: (column: string) => boolean = () => true) =>
    rows.map(row =>
      JSON.stringify(
        Object.fromEntries(Object.entries(row).filter(([column]) => !DROPPED.has(column) && keep(column))),
      ).replace(ids, id => labels.get(id)!),
    );
  const sorted = (rows: string[]) => [...rows].sort();
  return {
    pages: sorted(norm(pages.map(page => ({ ...page, deletedAt: !!page.deletedAt })))),
    notes: sorted(norm(notes)),
    mentions: sorted(norm(await table('mentions', '1'))),
    noteStamps: sorted(norm(await table('note_stamps', '1'))),
    pageLinks: sorted(norm(await table('page_links', '1'))),
    pins: sorted(norm(await table('pins', '1'), column => column !== 'id')),
    bindings: sorted(norm(await table('importer_bindings', '1'))),
    refusals: sorted(norm(await table('importer_refusals', '1'))),
    nodes: sorted(norm(await table('importer_nodes', '1'))),
    nodeLinks: sorted(norm(await table('importer_node_links', '1'))),
    state: sorted(norm(await table('importer_state', '1'))),
    runs: norm(await table('importer_runs', '"id"')),
    // In the order they were recorded and saved.
    runChanges: norm(await table('importer_run_changes', '"ord"')),
    flushes: norm(await table('importer_flushes', '"seq"')),
    activity: norm(await table('activity', '"seq"'), column => column !== 'id'),
  };
}

describe('importer flush replay (PostgreSQL, frozen crawl corpus)', () => {
  const out: Record<string, unknown> = { connectionString: connectionString.replace(/:[^:@/]*@/, ':***@') };
  afterAll(() => {
    if (process.env.KNOWLEDGE_REPLAY_OUT) writeFileSync(process.env.KNOWLEDGE_REPLAY_OUT, JSON.stringify(out, null, 2));
  });

  for (const file of corpora) {
    const flushes = JSON.parse(readFileSync(file, 'utf8')) as CapturedFlush[];
    const size = flushes[0]!.ops.length;
    const shapes: Record<string, CapturedFlush[]> = { [`${size}`]: flushes };
    // The same crawl several flushes at a time, carrying the last one's state: 5-page flushes four at
    // a time make the 20-page shape, 20-page flushes two at a time the 40-page one.
    const by = size === 5 ? 4 : size === 20 ? 2 : 0;
    if (by)
      shapes[`${size * by}`] = Array.from({ length: Math.ceil(flushes.length / by) }, (_, i) => {
        const group = flushes.slice(by * i, by * i + by);
        return { ops: group.flatMap(flush => flush.ops), state: group.at(-1)!.state };
      });

    for (const [size, shape] of Object.entries(shapes)) shapes[`${size} by path`] = byPath(shape);

    for (const [size, shape] of Object.entries(shapes)) {
      it(`${basename(file)} at ${size} pages a flush: under budget, no fallback, same tables as item by item`, async () => {
        const tag = `${basename(file, '.json')}_${size}`.replace(/\W/g, '_');
        const batched = await replay(`replay_batched_${tag}`, shape);
        // On a slow link the item-by-item save can itself run past the flush deadline, which is the
        // failure batching fixes; then there is nothing to compare against, and the direct run does it.
        const perItem = await itemByItem(() => replay(`replay_items_${tag}`, shape)).catch((error: unknown) => {
          if (!timed) throw error;
          return { failed: String((error as { cause?: unknown }).cause ?? error) };
        });
        const key = `${basename(file)}@${size}`;
        out[key] = {
          batched: batched.results.map(({ receipt: _, ...r }) => r),
          itemByItem: 'failed' in perItem ? perItem : perItem.results.map(({ receipt: _, ...r }) => r),
        };

        expect(batched.finished.counts).not.toHaveProperty('fallbacks');
        expect(batched.results.filter(flush => 'fallback' in flush.receipt).map(flush => flush.seq)).toEqual([]);
        const flushesWithOps = batched.results.filter(flush => flush.ops);
        const over = (pick: (flush: Flushed) => boolean) =>
          flushesWithOps
            .filter(pick)
            .map(({ seq, statements, saveMs }) => ({ seq, statements, saveMs: Math.round(saveMs) }));
        expect(over(flush => flush.statements > MAX_STATEMENTS)).toEqual([]);
        // By path, every page lands at its place on its first save: nothing waits to be moved.
        if (size.endsWith('by path')) {
          expect(batched.results.filter(flush => flush.receipt.moved).map(flush => flush.seq)).toEqual([]);
          expect(batched.results.flatMap(flush => flush.receipt.refused)).toEqual([]);
        }
        // Every settle slice, settle-only flushes included, within its statement bound.
        expect(
          batched.results
            .filter(flush => flush.settleStatements > MAX_STATEMENTS + flush.receipt.moved)
            .map(({ seq, settleStatements, receipt }) => ({ seq, settleStatements, moved: receipt.moved })),
        ).toEqual([]);
        // Timed only through the proxy: the save, and every whole request, settle-only ones included.
        if (timed) {
          expect(over(flush => flush.saveMs >= MAX_MS)).toEqual([]);
          expect(
            batched.results
              .filter(flush => flush.ms >= MAX_REQUEST_MS)
              .map(({ seq, ms }) => ({ seq, ms: Math.round(ms) })),
          ).toEqual([]);
        }
        if ('failed' in perItem) return;
        const [a, b] = [await dump(`replay_batched_${tag}`), await dump(`replay_items_${tag}`)];
        // By path, `agents` is a folder the host made, and its pages sit under it.
        if (size.endsWith('by path'))
          expect(a.pages.filter(row => /"id":"[^"]*\/docs\/agents\/tools"/.test(row))).toHaveLength(1);
        // Through the proxy the settle budget can end slices at different nodes, so the two runs split
        // the same work over different flushes: then the per-flush rows and the activity order can
        // differ, and the activity compares as a set. Directly against PostgreSQL every flush settles in
        // full, and that run compares them strictly. A slice the time budget cut also leaves the settle
        // cursor in the binding's state (an empty one once a later pass ends), and only the slower run
        // is cut, so through the proxy that key is left out.
        expect(batched.finished).toEqual({
          ...perItem.finished,
          runId: batched.finished.runId,
          lastSeq: timed ? batched.finished.lastSeq : perItem.finished.lastSeq,
        });
        out[key] = { ...(out[key] as object), strict: !timed };
        for (const table of Object.keys(a) as (keyof typeof a)[]) {
          if (timed && (table === 'flushes' || table === 'runs')) continue;
          const cursor = (rows: string[]) =>
            rows.filter(row => !(JSON.parse(row) as { key?: string }).key?.startsWith('mastra:settle:cursor'));
          const [x, y] =
            timed && table === 'activity'
              ? [[...a[table]].sort(), [...b[table]].sort()]
              : timed && table === 'state'
                ? [cursor(a[table]), cursor(b[table])]
                : [a[table], b[table]];
          expect({ [table]: x }).toEqual({ [table]: y });
        }
      });
    }
  }
});

it('batches incoming links when a late parent moves sixty children', async () => {
  const children: KnowledgeImporterOp[] = Array.from({ length: 60 }, (_, i) => ({
    op: 'upsert',
    item: { sourceId: `child-${i}`, title: `Child ${i}`, body: 'Child' },
  }));
  const references: KnowledgeImporterOp[] = children.map((_, i) => ({
    op: 'upsert',
    item: { sourceId: `ref-${i}`, title: `Reference ${i}`, body: 'Reference', links: [{ sourceId: `child-${i}` }] },
  }));
  const { results } = await replay('late_parent', [
    { ops: [...children, ...references] },
    { ops: [{ op: 'upsert', item: { sourceId: 'parent', title: 'Parent', body: 'Parent' } }] },
    { ops: children.map(op => (op.op === 'upsert' ? { ...op, item: { ...op.item, parent: 'parent' } } : op)) },
  ]);
  const save = results.find(row => row.ops === 60)!;
  expect(save.receipt.moved).toBe(60);
  expect(save.receipt.refused).toEqual([]);
  expect(save.receipt).not.toHaveProperty('fallback');
  expect(save.statements).toBeLessThan(250);
});

function linkedMoves(): CapturedFlush[] {
  const children = Array.from({ length: 12 }, (_, i) => ({
    sourceId: `child-${i}`,
    title: `Child ${i}`,
    body: 'Child',
  }));
  let seed = 47;
  const references: KnowledgeImporterOp[] = Array.from({ length: 504 }, (_, i) => {
    seed = (seed * 48271) % 2147483647;
    return {
      op: 'upsert',
      item: {
        sourceId: `ref-${i}`,
        title: `Ref ${i}`,
        body: 'Reference',
        links: [{ sourceId: `child-${seed % children.length}` }],
      },
    };
  });
  return [
    {
      ops: [...children, { sourceId: 'parent', title: 'Parent', body: 'Parent' }].map(item => ({ op: 'upsert', item })),
    },
    { ops: references.slice(0, 250) },
    { ops: references.slice(250) },
    {
      ops: [
        ...children.map(item => ({ op: 'upsert' as const, item: { ...item, parent: 'parent' } })),
        {
          op: 'upsert',
          item: { sourceId: 'ref-0', title: 'Ref 0', body: 'Changed', links: [{ sourceId: 'child-0' }] },
        },
        { op: 'remove', sourceId: 'ref-1' },
        { op: 'upsert', item: { sourceId: 'invalid', title: 'Invalid', body: 'Invalid', path: [] } },
      ],
    },
  ];
}

it('keeps a save with more than 500 linking pages batched and equivalent to serial writes', async () => {
  const shape = linkedMoves();
  const batched = await replay('grouped_moves', shape);
  const save = batched.results.find(row => row.ops === 15)!;
  expect(save.receipt.moved).toBe(12);
  expect(save.receipt.refused).toHaveLength(1);
  expect(save.receipt).not.toHaveProperty('fallback');
  expect(save.statements).toBeLessThan(800);
  const serial = await itemByItem(() => replay('serial_moves', shape));
  expect(batched.results.map(row => row.receipt)).toEqual(serial.results.map(row => row.receipt));
  expect(await dump('grouped_moves')).toEqual(await dump('serial_moves'));
});

it('rolls back every move group if recording the flush fails', async () => {
  const schema = 'rollback_moves';
  const proto = PgKnowledgeImporters.prototype;
  const record = proto.recordFlush;
  let before: Awaited<ReturnType<typeof dump>> | undefined;
  const spy = vi.spyOn(proto, 'recordFlush').mockImplementation(async function (this: PgKnowledgeImporters, input) {
    if (input.seq !== 4) return record.call(this, input);
    throw new Error('receipt write failed');
  });
  try {
    await expect(
      replay(schema, linkedMoves(), {
        beforeSend: async seq => {
          if (seq === 4) before = await dump(schema);
        },
      }),
    ).rejects.toThrow();
    expect(before).toBeDefined();
    expect(spy.mock.calls[3]?.[0].receipt).not.toHaveProperty('fallback');
    expect(await dump(schema)).toEqual(before);
  } finally {
    spy.mockRestore();
  }
});

it('reports bounded work counters when a serial save times out before its receipt', async () => {
  const shape = linkedMoves();
  for (const flush of shape.slice(1, 3))
    for (const op of flush.ops) if (op.op === 'upsert') op.item.links = [{ sourceId: 'child-0' }];
  shape[3] = {
    ops: [
      { op: 'upsert', item: { sourceId: 'child-0', title: 'Private title', body: 'Private body', parent: 'parent' } },
    ],
  };
  const warn = vi.fn();
  const proto = PgKnowledgeImporters.prototype;
  const original = proto.saveNode;
  let visits = 0;
  const spy = vi.spyOn(proto, 'saveNode').mockImplementation(async function (this: PgKnowledgeImporters, node) {
    if (node.sourceId.startsWith('ref-') && ++visits === 3) throw new KnowledgeTransactionDeadlineError();
    return original.call(this, node);
  });
  try {
    await expect(replay('timeout_counter', shape, { warn })).rejects.toThrow();
    expect(visits).toBe(3);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /seq=4 stage=pages .*fallbackReason=linker_limit moves=1 linkingVisits=3 sqlStatements=[1-9]\d*$/,
      ),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/Private|child-0|ref-/);
  } finally {
    spy.mockRestore();
    vi.restoreAllMocks();
  }
});
