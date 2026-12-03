import type { PlatformAlertEvent } from '@internal/factory-contract';

import { describe, expect, it, vi } from 'vitest';

import { AlertReadClient } from './read-tools.js';
import type { PlatformAlertIngestResult } from './rules.js';
import { compareStreamIds, createAlertSync } from './sync.js';
import type { AlertAck, AlertBinding, AlertSyncCursor, AlertSyncDeps } from './sync.js';

type LoggedEvent = PlatformAlertEvent & { streamId: string };

function setup(
  results: Array<PlatformAlertIngestResult | Error> = [],
  { bound, ...overrides }: Partial<AlertSyncDeps> & { bound?: AlertBinding[] } = {},
) {
  const log: LoggedEvent[] = [];
  let seq = 0;
  const append = (
    incidentId: string,
    type: PlatformAlertEvent['type'] = 'alert.opened',
    extra: { projectId?: string; severity?: PlatformAlertEvent['incident']['severity'] } = {},
  ) => {
    seq++;
    log.push({
      streamId: `${seq}-0`,
      eventId: `${incidentId}:${type}`,
      type,
      occurredAt: '2026-11-13T10:00:00Z',
      organizationId: 'org-1',
      incident: {
        id: incidentId,
        fingerprint: 'fp',
        eventType: 'observability.rule',
        severity: extra.severity ?? 'error',
        openedAt: '2026-11-13T10:00:00Z',
        resolvedAt: null,
        eventCount: 1,
      },
      workKey: { kind: 'rule', ruleId: 'rule-1' },
      projectId: extra.projectId ?? 'p1',
      region: 'us',
      summary: 'x',
      ...(type === 'alert.thread_linked' ? { slack: { teamId: 'T1', channelId: 'C1', ts: '1.1' } } : {}),
    });
  };
  let cursor: AlertSyncCursor = {};
  const acks: AlertAck[] = [];
  const ingested: string[] = [];
  const floors: Record<string, string | undefined> = {};
  const creates: Record<string, boolean> = {};
  const filedOnly: string[] = [];
  const queue = [...results];
  const reads: Array<string | undefined> = [];
  let bindings: AlertBinding[] = bound ?? [
    { factoryProjectId: 'fp-1', labels: null, createdAt: new Date('2026-11-01'), approvedAt: new Date('2026-11-01') },
  ];
  const sync = createAlertSync({
    organizationId: async () => 'org-1',
    listEvents: async after => {
      reads.push(after);
      const from = after ? log.findIndex(e => e.streamId === after) + 1 : 0;
      return { events: log.slice(from, from + 2), nextCursor: from + 2 < log.length ? 'more' : null };
    },
    ack: async ack => void acks.push(ack),
    loadCursor: async () => structuredClone(cursor),
    saveCursor: async next => void (cursor = structuredClone(next)),
    listProjects: async () => [
      { id: 'fp-1', orgId: 'org-1' },
      { id: 'fp-2', orgId: 'org-1' },
      { id: 'fp-other', orgId: 'org-2' },
    ],
    intakeEnabled: async orgId => orgId === 'org-1',
    bindings: async () => bindings,
    ingest: async input => {
      const key = `${input.factoryProjectId}:${input.event.eventId}`;
      ingested.push(key);
      floors[key] = input.severityFloor;
      creates[key] = input.createCards !== false;
      if (input.filedIncidentsOnly) filedOnly.push(key);
      const next = queue.shift() ?? { status: 'replayed', card: { workItemId: 'w1', board: 'work' } };
      if (next instanceof Error) throw next;
      return next;
    },
    workItemUrl: ({ workItemId }) => `http://factory/${workItemId}`,
    maxPendingTicks: 3,
    ...overrides,
  });
  return {
    sync,
    append,
    acks,
    ingested,
    floors,
    creates,
    filedOnly,
    cursor: () => cursor,
    seedCursor: (next: AlertSyncCursor) => void (cursor = next),
    reads,
    bind: (next: AlertBinding[]) => void (bindings = next),
  };
}

/** `createdAt` of the default binding, as the cursor records it. */
const BOUND_AT = '2026-11-01T00:00:00.000Z';
const committed = { status: 'committed', workItemId: 'w1', board: 'work', created: true, reopened: false, filedIncident: true } as const;

describe('createAlertSync', () => {
  it('starts a newly bound project from the incidents still open, then tails the log', async () => {
    const { sync, append, ingested, cursor } = setup();
    append('i1');
    append('i2');
    append('i2', 'alert.resolved');
    append('i1', 'alert.thread_linked');
    await sync();
    // i2 recovered before the project was bound: no card for it.
    expect(ingested).toEqual(['fp-1:i1:alert.opened', 'fp-1:i1:alert.thread_linked']);
    expect(cursor()).toEqual({ projects: { 'fp-1': { after: '4-0', boundAt: BOUND_AT } } });

    append('i3');
    append('i3', 'alert.resolved');
    await sync();
    expect(ingested.slice(2)).toEqual(['fp-1:i3:alert.opened', 'fp-1:i3:alert.resolved']);
  });

  it('acks each card it lands on', async () => {
    const { sync, append, acks } = setup([committed]);
    append('i1');
    append('i1', 'alert.thread_linked');
    await sync();
    expect(acks.map(a => [a.incidentId, a.workItemUrl, a.slackReply])).toEqual([
      ['i1', 'http://factory/w1', 'platform'],
      ['i1', 'http://factory/w1', 'platform'],
    ]);
  });

  it("doesn't ack a card that only noted the incident's early resolve", async () => {
    const { sync, append, acks } = setup([{ ...committed, created: false, filedIncident: false }]);
    append('i2', 'alert.resolved');
    await sync();
    expect(acks).toEqual([]);
  });

  it('holds a project on an unfiled create, then resumes from it', async () => {
    const { sync, append, ingested, cursor } = setup([{ status: 'pending' }]);
    append('i1');
    await sync();
    expect(cursor().projects?.['fp-1']?.after).toBeNull();
    append('i1', 'alert.resolved');
    await sync();
    expect(ingested).toEqual(['fp-1:i1:alert.opened', 'fp-1:i1:alert.opened', 'fp-1:i1:alert.resolved']);
    expect(cursor().projects?.['fp-1']).toEqual({ after: '2-0', boundAt: BOUND_AT });
  });

  it('moves past an event that never files after the pending limit', async () => {
    const pending = { status: 'pending' } as const;
    const { sync, append, cursor } = setup([pending, pending, pending]);
    append('i1');
    await sync();
    await sync();
    expect(cursor().projects?.['fp-1']?.after).toBeNull();
    await sync();
    expect(cursor().projects?.['fp-1']?.after).toBe('1-0');
  });

  it('holds on an ingest error so the event is retried', async () => {
    const { sync, append, cursor } = setup([new Error('db down')]);
    append('i1');
    const summary = await sync();
    expect(summary.failed).toBe(1);
    expect(cursor().projects?.['fp-1']?.after).toBeNull();
  });

  it('keeps retrying a failing ingest or ack past the pending limit, then moves on once it lands', async () => {
    const failures = Array.from({ length: 35 }, () => new Error('db down'));
    const { sync, append, cursor } = setup([...failures, committed]);
    append('i1');
    for (let i = 0; i < 35; i++) await sync();
    expect(cursor().projects?.['fp-1']?.after).toBeNull();
    await sync();
    expect(cursor().projects?.['fp-1']?.after).toBe('1-0');

    let ackFailures = 35;
    const acked = setup([], {
      ack: async () => {
        if (ackFailures-- > 0) throw new Error('platform down');
      },
    });
    acked.append('i1');
    for (let i = 0; i < 35; i++) await acked.sync();
    expect(acked.cursor().projects?.['fp-1']?.after).toBeNull();
    await acked.sync();
    expect(acked.cursor().projects?.['fp-1']?.after).toBe('1-0');
  });

  it("lets a severity raise file a card only where the binding takes it, and reach every card's owner", async () => {
    const { sync, append, ingested, creates } = setup([], {
      bound: [
        { factoryProjectId: 'fp-1', labels: null, createdAt: new Date('2026-11-01'), approvedAt: new Date('2026-11-01') },
        { factoryProjectId: 'fp-2', labels: ['platform-project:p2'], createdAt: new Date('2026-11-02'), approvedAt: new Date('2026-11-02') },
      ],
    });
    await sync();
    append('i1', 'alert.severity_raised', { projectId: 'p2', severity: 'critical' });
    await sync();
    expect(ingested).toEqual(['fp-1:i1:alert.severity_raised', 'fp-2:i1:alert.severity_raised']);
    expect(creates).toEqual({ 'fp-1:i1:alert.severity_raised': false, 'fp-2:i1:alert.severity_raised': true });
  });

  it("routes a first fire by its binding's labels and follows the incident everywhere after", async () => {
    const { sync, append, ingested } = setup([], {
      bound: [
        { factoryProjectId: 'fp-1', labels: null, createdAt: new Date('2026-11-01'), approvedAt: new Date('2026-11-01') },
        { factoryProjectId: 'fp-2', labels: ['platform-project:p2'], createdAt: new Date('2026-11-02'), approvedAt: new Date('2026-11-02') },
      ],
    });
    await sync();
    append('i1', 'alert.opened', { projectId: 'p1' });
    append('i2', 'alert.opened', { projectId: 'p2' });
    append('i2', 'alert.resolved', { projectId: 'p2' });
    await sync();
    expect(ingested).toEqual([
      'fp-1:i1:alert.opened',
      'fp-1:i2:alert.resolved',
      'fp-2:i2:alert.opened',
      'fp-2:i2:alert.resolved',
    ]);
  });

  it('takes a below-floor severity only where the binding names it', async () => {
    const { sync, append, ingested, floors } = setup([], {
      bound: [
        { factoryProjectId: 'fp-1', labels: null, createdAt: new Date('2026-11-01'), approvedAt: new Date('2026-11-01') },
        { factoryProjectId: 'fp-2', labels: ['severity:warning'], createdAt: new Date('2026-11-02'), approvedAt: new Date('2026-11-02') },
      ],
    });
    await sync();
    append('i1', 'alert.opened', { severity: 'warning' });
    await sync();
    expect(ingested).toEqual(['fp-2:i1:alert.opened']);
    expect(floors['fp-2:i1:alert.opened']).toBe('info');
  });

  it("keeps an unbound project's place, so binding it again resumes instead of scanning the log again", async () => {
    const { sync, append, ingested, filedOnly, cursor, bind, reads } = setup();
    append('i1');
    await sync();
    bind([]);
    await sync();
    expect(cursor().projects?.['fp-1']?.after).toBe('1-0');
    append('i1', 'alert.resolved');
    append('i2');
    // An incident that came and went while the project was unbound files no card: its fire only
    // lands on a card that already holds it. One that came back and is still open files as usual.
    append('i3');
    append('i3', 'alert.resolved');
    append('i4');
    append('i4', 'alert.resolved');
    append('i4');
    bind([{ factoryProjectId: 'fp-1', labels: null, createdAt: new Date('2026-11-05'), approvedAt: new Date('2026-11-05') }]);
    reads.length = 0;
    await sync();
    expect(reads[0]).toBe('1-0');
    expect(ingested).toEqual([
      'fp-1:i1:alert.opened',
      'fp-1:i1:alert.resolved',
      'fp-1:i2:alert.opened',
      'fp-1:i3:alert.opened',
      'fp-1:i3:alert.resolved',
      'fp-1:i4:alert.opened',
      'fp-1:i4:alert.resolved',
      'fp-1:i4:alert.opened',
    ]);
    expect(filedOnly).toEqual(['fp-1:i3:alert.opened']);
    expect(cursor().projects?.['fp-1']).toEqual({ after: '8-0', boundAt: '2026-11-05T00:00:00.000Z' });
  });

  it('keeps a recovery the project missed when it is rebound again before catching up', async () => {
    const { sync, append, ingested, filedOnly, bind } = setup([
      committed,
      { status: 'missing' },
      { status: 'remembered' },
      new Error('storage down'),
    ]);
    append('i1');
    await sync();
    append('i2');
    append('i2', 'alert.resolved');
    append('i1', 'alert.resolved');
    append('i3');
    bind([{ factoryProjectId: 'fp-1', labels: null, createdAt: new Date('2026-11-05'), approvedAt: new Date('2026-11-05') }]);
    // The catch-up stops at i1's recovery, then the project is rebound before it retries.
    await sync();
    bind([{ factoryProjectId: 'fp-1', labels: null, createdAt: new Date('2026-11-06'), approvedAt: new Date('2026-11-06') }]);
    await sync();
    expect(ingested).toEqual([
      'fp-1:i1:alert.opened',
      'fp-1:i2:alert.opened',
      'fp-1:i2:alert.resolved',
      'fp-1:i1:alert.resolved',
      'fp-1:i1:alert.resolved',
      'fp-1:i3:alert.opened',
    ]);
    expect(filedOnly).toEqual(['fp-1:i2:alert.opened']);
  });

  it('notices a project unbound and bound again between two syncs', async () => {
    const { sync, append, ingested, filedOnly, bind } = setup();
    append('i1');
    await sync();
    append('i2');
    append('i2', 'alert.resolved');
    append('i3');
    bind([{ factoryProjectId: 'fp-1', labels: null, createdAt: new Date('2026-11-05'), approvedAt: new Date('2026-11-05') }]);
    await sync();
    expect(ingested).toEqual([
      'fp-1:i1:alert.opened',
      'fp-1:i2:alert.opened',
      'fp-1:i2:alert.resolved',
      'fp-1:i3:alert.opened',
    ]);
    expect(filedOnly).toEqual(['fp-1:i2:alert.opened']);
  });

  it('retries a failed opening ack and lands the recovery when the incident resolved while unbound', async () => {
    const acks: string[] = [];
    let ackDown = true;
    const { sync, append, ingested, filedOnly, cursor, bind } = setup([committed], {
      ack: async ack => {
        if (ackDown) throw new Error('platform down');
        acks.push(ack.incidentId);
      },
    });
    append('i1');
    // The card is filed, but its opening ack fails, so the cursor holds before the opening.
    await sync();
    expect(cursor().projects?.['fp-1']?.after).toBeNull();
    bind([]);
    await sync();
    append('i1', 'alert.resolved');
    ackDown = false;
    bind([{ factoryProjectId: 'fp-1', labels: null, createdAt: new Date('2026-11-05'), approvedAt: new Date('2026-11-05') }]);
    await sync();
    // The opening replays onto the card it filed (so the ack lands) and the recovery goes through.
    expect(ingested).toEqual(['fp-1:i1:alert.opened', 'fp-1:i1:alert.opened', 'fp-1:i1:alert.resolved']);
    expect(filedOnly).toEqual(['fp-1:i1:alert.opened']);
    expect(acks).toEqual(['i1', 'i1']);
    expect(cursor().projects?.['fp-1']?.after).toBe('2-0');
  });

  it('retries a failed opening ack after a rebind whose labels no longer take the incident', async () => {
    const acks: string[] = [];
    let ackDown = true;
    const { sync, append, ingested, filedOnly, cursor, bind } = setup(
      [committed, { status: 'replayed', card: { workItemId: 'w1', board: 'work' } }, { status: 'missing' }],
      {
        bound: [{ factoryProjectId: 'fp-1', labels: ['platform-project:p1'], createdAt: new Date('2026-11-01'), approvedAt: new Date('2026-11-01') }],
        ack: async ack => {
          if (ackDown) throw new Error('platform down');
          acks.push(ack.incidentId);
        },
      },
    );
    await sync();
    append('i1', 'alert.opened', { projectId: 'p1' });
    // The card is filed, but its opening ack fails, so the cursor holds before the opening.
    await sync();
    ackDown = false;
    append('i2', 'alert.opened', { projectId: 'p1' });
    bind([{ factoryProjectId: 'fp-1', labels: ['platform-project:p2'], createdAt: new Date('2026-11-05'), approvedAt: new Date('2026-11-05') }]);
    await sync();
    // Both openings replay only onto a card that holds them: i1's card is acked, i2 files nothing.
    expect(ingested).toEqual(['fp-1:i1:alert.opened', 'fp-1:i1:alert.opened', 'fp-1:i2:alert.opened']);
    expect(filedOnly).toEqual(['fp-1:i1:alert.opened', 'fp-1:i2:alert.opened']);
    expect(acks).toEqual(['i1']);
    expect(cursor().projects?.['fp-1']?.after).toBe('2-0');

    // After the catch-up, an opening the new labels don't take isn't delivered at all.
    append('i3', 'alert.opened', { projectId: 'p1' });
    await sync();
    expect(ingested).toHaveLength(3);
  });

  it('files no card for an incident that came and went during a rebind with no poll in between', async () => {
    const { sync, append, ingested, filedOnly, bind } = setup([
      committed,
      { status: 'missing' },
      { status: 'missing' },
    ]);
    append('i1');
    await sync();
    append('i2');
    append('i2', 'alert.severity_raised', { severity: 'critical' });
    append('i2', 'alert.resolved');
    bind([{ factoryProjectId: 'fp-1', labels: null, createdAt: new Date('2026-11-05'), approvedAt: new Date('2026-11-05') }]);
    await sync();
    expect(ingested).toEqual([
      'fp-1:i1:alert.opened',
      'fp-1:i2:alert.opened',
      'fp-1:i2:alert.severity_raised',
      'fp-1:i2:alert.resolved',
    ]);
    expect(filedOnly).toEqual(['fp-1:i2:alert.opened', 'fp-1:i2:alert.severity_raised']);
  });

  it('keeps tailing a project whose binding is unchanged, and records the binding on an older place', async () => {
    const { sync, append, ingested, cursor, seedCursor } = setup();
    append('i1');
    append('i2');
    append('i2', 'alert.resolved');
    seedCursor({ projects: { 'fp-1': { after: '1-0' } } });
    await sync();
    expect(ingested).toEqual(['fp-1:i2:alert.opened', 'fp-1:i2:alert.resolved']);
    expect(cursor().projects?.['fp-1']).toEqual({ after: '3-0', boundAt: BOUND_AT });
  });

  it('drops the place of a project that no longer exists', async () => {
    const { sync, append, cursor, seedCursor, bind } = setup([], {
      bound: [{ factoryProjectId: 'fp-gone', labels: null, createdAt: new Date('2026-11-01'), approvedAt: new Date('2026-11-01') }],
    });
    seedCursor({ projects: { 'fp-gone': { after: '1-0', boundAt: '2026-11-01T00:00:00.000Z' } } });
    append('i1');
    bind([]);
    await sync();
    expect(cursor().projects?.['fp-gone']).toBeUndefined();
  });

  it("scans a newly bound project's log a few pages per sync before feeding it", async () => {
    const { sync, append, ingested, cursor, reads } = setup([], { maxScanPages: 2 });
    for (const id of ['i1', 'i2', 'i3', 'i4', 'i5']) append(id);
    append('i2', 'alert.resolved');
    append('i4', 'alert.resolved');
    append('i6');
    // Eight events at two per page: four pages, two per sync.
    await sync();
    expect(reads).toHaveLength(2);
    expect(ingested).toEqual([]);
    expect(cursor().projects?.['fp-1']).toEqual({
      after: null,
      boundAt: BOUND_AT,
      scan: { through: '4-0', open: ['i1', 'i2', 'i3', 'i4'] },
    });
    reads.length = 0;
    await sync();
    expect(reads.slice(0, 2)).toEqual(['4-0', '6-0']);
    expect(ingested).toEqual([
      'fp-1:i1:alert.opened',
      'fp-1:i3:alert.opened',
      'fp-1:i5:alert.opened',
      'fp-1:i6:alert.opened',
    ]);
    expect(cursor().projects?.['fp-1']).toEqual({ after: '8-0', boundAt: BOUND_AT });
  });

  it("claims the thread reply only where the Factory's Slack app can post", async () => {
    const { sync, append, acks } = setup([committed], { canReplyInThread: async thread => thread.channelId !== 'C1' });
    append('i1');
    append('i1', 'alert.thread_linked');
    await sync();
    expect(acks.map(a => a.slackReply)).toEqual(['factory', 'platform']);
  });

  it('orders stream ids numerically', () => {
    expect(compareStreamIds('10-0', '9-5')).toBeGreaterThan(0);
    expect(compareStreamIds('9-10', '9-9')).toBeGreaterThan(0);
    expect(compareStreamIds('9-1', '9-1')).toBe(0);
  });
});

describe('AlertReadClient', () => {
  const minted = (n: number, expiresAt: string) => ({
    token: `tok-${n}`,
    region: 'eu' as const,
    observabilityBaseUrl: 'http://eu.obs/',
    projectId: 'p1',
    expiresAt,
  });

  it("reads from the token's region with the project pinned, re-minting once on a 401", async () => {
    let n = 0;
    const mint = vi.fn(async () => minted(++n, '2026-11-13T10:15:00Z'));
    const fetch = vi.fn(async (_url: string, init?: RequestInit) =>
      (init?.headers as Record<string, string>).authorization === 'Bearer tok-1'
        ? new Response('expired', { status: 401 })
        : new Response('{"logs":[]}'),
    );
    const client = new AlertReadClient({ mint, fetch: fetch as never, now: () => Date.parse('2026-11-13T10:00:00Z') });
    await expect(
      client.read('org-1', 'inc-1', { method: 'GET', path: '/logs', query: { status: 'error' } }),
    ).resolves.toEqual({ logs: [] });
    expect(mint).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1]![0]).toBe('http://eu.obs/alert-read/observability/logs?status=error');
    expect(fetch.mock.calls[1]![1]!.headers).toMatchObject({
      authorization: 'Bearer tok-2',
      'x-mastra-organization-id': 'org-1',
      'x-mastra-project-id': 'p1',
    });
  });

  it('reuses a token until two minutes before it expires', async () => {
    let now = Date.parse('2026-11-13T10:00:00Z');
    let n = 0;
    const mint = vi.fn(async () => minted(++n, '2026-11-13T10:15:00Z'));
    const client = new AlertReadClient({ mint, fetch: (async () => new Response('{}')) as never, now: () => now });
    await client.read('org-1', 'inc-1', { method: 'GET', path: '/traces' });
    now = Date.parse('2026-11-13T10:12:00Z');
    await client.read('org-1', 'inc-1', { method: 'GET', path: '/traces' });
    // Three minutes left: still reused.
    expect(mint).toHaveBeenCalledTimes(1);
    now = Date.parse('2026-11-13T10:13:30Z');
    await client.read('org-1', 'inc-1', { method: 'GET', path: '/traces' });
    expect(mint).toHaveBeenCalledTimes(2);
  });

  it('sets a project up once when it is bound, before applying its events, and retries a failed setup', async () => {
    const calls: string[] = [];
    let fail = true;
    const env = setup([], {
      projectBound: async ({ orgId, factoryProjectId }) => {
        calls.push(`${orgId}/${factoryProjectId}`);
        if (fail) throw new Error('boards not ready');
      },
    });
    env.append('i1');
    const first = await env.sync();
    expect(first.errors).toEqual([{ projectId: 'fp-1', error: 'boards not ready' }]);
    expect(env.ingested).toEqual([]);
    expect(env.cursor().projects?.['fp-1']).toBeUndefined();

    fail = false;
    await env.sync();
    await env.sync();
    expect(calls).toEqual(['org-1/fp-1', 'org-1/fp-1']);
    expect(env.ingested).toEqual(['fp-1:i1:alert.opened']);

    env.bind([]);
    await env.sync();
    env.bind([{ factoryProjectId: 'fp-1', labels: null, createdAt: new Date('2026-11-05'), approvedAt: new Date('2026-11-05') }]);
    await env.sync();
    expect(calls).toEqual(['org-1/fp-1', 'org-1/fp-1', 'org-1/fp-1']);
  });

  it('leaves a binding no admin approved inert: no board setup, no reads, no cards, until one approves it', async () => {
    const calls: string[] = [];
    const unapproved = { factoryProjectId: 'fp-1', labels: null, createdAt: new Date('2026-11-01'), approvedAt: null };
    const env = setup([], {
      bound: [unapproved],
      projectBound: async ({ factoryProjectId }) => void calls.push(factoryProjectId),
    });
    env.append('i1');
    const summary = await env.sync();
    expect(summary.projects).toBe(0);
    expect(calls).toEqual([]);
    expect(env.reads).toEqual([]);
    expect(env.ingested).toEqual([]);
    expect(env.cursor().projects).toBeUndefined();

    env.bind([{ ...unapproved, approvedAt: new Date('2026-11-02') }]);
    await env.sync();
    expect(calls).toEqual(['fp-1']);
    expect(env.ingested).toEqual(['fp-1:i1:alert.opened']);
  });

  it('sets up a project bound before setup existed, once, keeping its place', async () => {
    const calls: string[] = [];
    const env = setup([], { projectBound: async ({ factoryProjectId }) => void calls.push(factoryProjectId) });
    env.append('i1');
    env.append('i2');
    env.append('i3');
    env.seedCursor({ projects: { 'fp-1': { after: '2-0' } } });
    await env.sync();
    await env.sync();
    expect(calls).toEqual(['fp-1']);
    expect(env.ingested).toEqual(['fp-1:i3:alert.opened']);
    expect(env.cursor().projects?.['fp-1']).toEqual({ after: '3-0', boundAt: BOUND_AT, boardSetUp: true });
  });
});
