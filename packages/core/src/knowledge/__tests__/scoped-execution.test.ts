import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryStore } from '../../storage/mock';
import type { KnowledgeActionContext } from '../index';
import { Knowledge, KnowledgeImporter } from '../index';
import { conceptEmbedder, MemoryVector } from './semantic-fixtures';

async function setup(
  afterStage?: (id: string) => Promise<void>,
  repeat = false,
  downgrade = false,
  readReview = false,
  readTarget = false,
  longBody = false,
) {
  const scope = 'org:test';
  let captured: KnowledgeActionContext['submission'];
  class Source extends KnowledgeImporter({ id: 'cases', label: 'Cases' }) {
    actions = {
      forward: {
        description: 'Forward',
        revision: '1',
        timeoutMs: 3000,
        inputSchema: z.object({ target: z.string(), version: z.number() }),
        outputSchema: z.string(),
        execute: async ({ args, delegate }: KnowledgeActionContext) => {
          const input = z.object({ target: z.string(), version: z.number() }).parse(args);
          await delegate!(input);
          if (repeat) await delegate!(input);
          return 'accepted';
        },
      },
      submit: {
        description: 'Submit',
        revision: '1',
        timeoutMs: 3000,
        inputSchema: z.strictObject({ target: z.string(), version: z.number() }),
        outputSchema: z.string(),
        execute: async ({ args, submission, invocationId, knowledge }: KnowledgeActionContext) => {
          if (readReview) await knowledge.read(review.id);
          captured = submission;
          const { target, version } = z.object({ target: z.string(), version: z.number() }).parse(args);
          if (readTarget) {
            const snapshot = z.object({ page: z.object({ version: z.number() }) }).parse(await knowledge.read(target));
            submission?.stage(target, snapshot.page.version, 'submitted refund');
          } else submission?.stage(target, version, 'submitted refund');
          await afterStage?.(invocationId);
          return 'private reply';
        },
      },
    };
    async import() {}
  }
  const embedder = { fail: false, calls: 0 };
  const vector = new MemoryVector();
  const kb = new Knowledge({
    vector,
    embedder: conceptEmbedder(embedder),
    storage: new InMemoryStore(),
    scopes: downgrade
      ? { 'guest:$id': {} }
      : {
          'guest:$id': {},
          'org:$id': {
            access: [
              { principal: 'self', role: 'owner' },
              { principal: 'guest:$id', role: 'viewer' },
            ],
          },
        },
    tools: true,
    importers: [new Source({ id: 'local', target: 'org:test#source' })],
  });
  const store = await kb.getStorage();
  if (downgrade)
    vi.spyOn(store, 'getScopeDeclarations').mockResolvedValue({
      'org:$id': {
        access: [
          { principal: 'self', role: 'owner' },
          { principal: 'guest:$id', role: 'owner' },
        ],
      },
    });
  const create = async (path: string) =>
    (
      await kb.upsertPage({
        scope,
        path,
        name: path,
        body: path === 'submission' ? (longBody ? 'vacation\n'.repeat(4000) : 'vacation') : 'original',
      })
    ).page;
  const source = await create('source'),
    target = await create('submission'),
    review = await create('review');
  const bind = () =>
    kb.bindAction({
      pageId: source.id,
      expectedVersion: source.version,
      instanceId: 'local',
      definition: 'cases/submit',
      minimumRole: 'viewer',
      revision: '1',
      writeTargetId: target.id,
    });
  const tools = kb.createTools({ principals: ['guest:test'] });
  const call = (extra: Record<string, unknown> = {}, abortSignal?: AbortSignal) =>
    tools.knowledge_call!.execute!(
      { ref: source.id, args: { target: target.id, version: target.version, ...extra }, reason: 'Submit' },
      { abortSignal },
    );
  const ledger = new Map<string, string>();
  function fixture() {
    const caps = store.getCapabilities();
    vi.spyOn(store, 'getCapabilities').mockReturnValue({ ...caps, coordinationV1: true });
    const transaction = store.transaction.bind(store);
    vi.spyOn(store, 'transaction').mockImplementation(fn =>
      transaction(async tx => {
        const grant = downgrade
          ? vi.spyOn(tx, 'getScopeDeclarations').mockResolvedValue({
              'org:$id': {
                access: [
                  { principal: 'self', role: 'owner' },
                  { principal: 'guest:$id', role: 'viewer' },
                ],
              },
            })
          : undefined;
        const spy = vi.spyOn(tx, 'coordination', 'get').mockReturnValue({
          read: async key => ledger.get(key) ?? null,
          insert: async (key, value) => {
            if (ledger.has(key)) return false;
            ledger.set(key, value);
            return true;
          },
        });
        try {
          return await fn(tx);
        } finally {
          spy.mockRestore();
          grant?.mockRestore();
        }
      }),
    );
  }
  return {
    async issue(expiresAt = Date.now() + 60000, minimumRole: 'viewer' | 'owner' = 'viewer') {
      const recipient = await kb.bindAction({
        pageId: source.id,
        expectedVersion: 1,
        action: 'child',
        acceptsDelegation: true,
        instanceId: 'local',
        definition: 'cases/submit',
        revision: '1',
        minimumRole,
      });
      const input = {
        pageId: source.id,
        instanceId: 'local',
        definition: 'cases/forward',
        revision: '1',
        minimumRole: 'viewer' as const,
      };
      const issuer = await kb.bindAction({
        ...input,
        expectedVersion: recipient.version,
        writeTargetId: target.id,
        delegate: { bindingId: recipient.actionBindings![0]!.id, expiresAt },
      });
      return () =>
        kb.bindAction({ ...input, expectedVersion: issuer.version, replaceBindingId: issuer.actionBindings![1]!.id });
    },
    vector,
    removeReview: () => kb.removePage({ scope, path: 'review' }),
    store,
    search: async (query: string) => JSON.stringify(await tools.knowledge_search!.execute!({ query, limit: 1 }, {})),
    embedder,
    fixture,
    bind,
    call,
    ledger,
    target,
    review,
    read: (id: string) => store.getPage({ id, read: 'all' }),
    captured: () => captured,
  };
}
it('requires coordination before installing a write capability', async () => {
  const f = await setup();
  await expect(f.bind()).rejects.toThrow(/coordination/);
});
it('accepts one scoped proposal, records both identities and expires the capability', async () => {
  const f = await setup();
  f.fixture();
  const page = await f.bind();
  const binding = page.actionBindings![0]!;
  expect(await f.search('holiday')).toContain(f.target.id);
  const before = f.embedder.calls;
  expect(await f.call()).toMatchObject({ status: 'success', result: 'private reply' });
  expect(f.embedder.calls).toBeGreaterThan(before);
  expect(await f.search('holiday')).not.toContain(f.target.id);
  expect(await f.search('reimbursement')).toContain(f.target.id);
  expect(await f.read(f.target.id)).toMatchObject({ body: 'submitted refund', version: 2 });
  const audit = [...f.ledger].find(([key]) => key.startsWith('execution:'))!;
  expect(JSON.parse(audit[1])).toMatchObject({
    executor: `binding:${binding.id}`,
    caller: JSON.stringify(['guest:test']),
  });
  expect(() => f.captured()!.stage(f.target.id, 2, 'again')).toThrow();
});
it('rejects forged authority, stale versions and other targets', async () => {
  const f = await setup();
  f.fixture();
  await f.bind();
  for (const field of ['identity', 'scope', 'token', 'executor', 'grant'])
    expect(await f.call({ [field]: 'owner' })).toMatchObject({ code: 'invalid_input' });
  for (const extra of [{ target: f.review.id }, { version: 2 }])
    expect(await f.call(extra)).toMatchObject({ status: 'refused' });
  for (const page of [f.target, f.review]) expect(await f.read(page.id)).toEqual(page);
});
it('delegates one edit but does not forward the private child response', async () => {
  const f = await setup();
  f.fixture();
  await f.issue();
  expect(await f.call()).toMatchObject({ status: 'success', result: 'accepted' });
  expect(await f.read(f.target.id)).toMatchObject({ version: 2, body: 'submitted refund' });
});
it.each(['role', 'scope', 'cost', 'expiry', 'revocation'])(
  'refuses nested %s violations without committing a proposal',
  async mode => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      let revoke: () => Promise<unknown>;
      const f = await setup(async () => {
        if (mode === 'revocation') await revoke();
        if (mode === 'expiry') clock.mockReturnValue(now + 1000);
      }, mode === 'cost');
      f.fixture();
      revoke = await f.issue(now + 1000, mode === 'role' ? 'owner' : 'viewer');
      expect(await f.call(mode === 'scope' ? { target: f.review.id } : {})).toMatchObject({
        status: 'refused',
        code: 'conflict',
      });
      expect(await f.read(f.target.id)).toEqual(f.target);
      expect(await f.read(f.review.id)).toEqual(f.review);
      expect([...f.ledger.keys()].some(k => k.startsWith('execution:'))).toBe(false);
    } finally {
      clock.mockRestore();
    }
  },
);

it('denies a viewer when only the recipient needs the role lost at commit', async () => {
  const staged = vi.fn(async () => {});
  const f = await setup(staged, false, true);
  f.fixture();
  await f.issue(Date.now() + 60000, 'owner');
  expect(await f.call()).toMatchObject({ status: 'refused', code: 'conflict' });
  expect(staged).toHaveBeenCalledOnce();
  expect(await f.read(f.target.id)).toEqual(f.target);
  expect([...f.ledger.keys()].some(k => k.startsWith('execution-refusal:'))).toBe(true);
});

it('withholds a refusal when the invocation already has a committed receipt', async () => {
  const f = await setup(async id => {
    f.ledger.set(`receipt:${id}`, 'committed');
    throw new Error('reply unavailable');
  });
  f.fixture();
  await f.bind();
  expect(await f.call()).toEqual({ status: 'pending', invocationId: expect.any(String) });
  expect([...f.ledger.keys()]).toEqual([expect.stringMatching(/^receipt:/)]);
});

it('returns pending when a committed projection stalls and the caller cancels', async () => {
  const f = await setup();
  f.fixture();
  await f.bind();
  const controller = new AbortController();
  let release!: () => void;
  const stall = new Promise<void>(resolve => {
    release = resolve;
  });
  vi.spyOn(f.vector, 'upsert').mockImplementationOnce(async () => {
    controller.abort();
    await stall;
    return [];
  });
  try {
    expect(await f.call({}, controller.signal)).toMatchObject({ status: 'pending' });
  } finally {
    release();
  }
  expect(await f.read(f.target.id)).toMatchObject({ version: 2 });
});
it('repairs a committed semantic projection after losing the transaction reply', async () => {
  const f = await setup();
  f.fixture();
  await f.bind();
  const transaction = f.store.transaction.bind(f.store);
  vi.spyOn(f.store, 'transaction').mockImplementationOnce(async fn => {
    await transaction(fn);
    throw Error('lost');
  });
  expect(await f.call()).toMatchObject({ status: 'pending' });
  expect(await f.search('holiday')).not.toContain(f.target.id);
  expect(await f.search('reimbursement')).toContain(f.target.id);
});
it('does not embed a rolled back write', async () => {
  const f = await setup();
  f.fixture();
  await f.bind();
  const before = f.embedder.calls;
  const transaction = f.store.transaction.bind(f.store);
  vi.spyOn(f.store, 'transaction').mockImplementationOnce(fn =>
    transaction(async tx => {
      vi.spyOn(tx, 'replacePageBodyLinks').mockRejectedValueOnce(Error('link write failed'));
      return fn(tx);
    }),
  );
  expect(await f.call()).toMatchObject({ status: 'refused' });
  expect(f.embedder.calls).toBe(before);
  expect(await f.read(f.target.id)).toEqual(f.target);
});
it('returns pending if final authorization stalls after the write commits', async () => {
  const f = await setup();
  f.fixture();
  await f.bind();
  const controller = new AbortController();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => {
    release = resolve;
  });
  const transaction = f.store.transaction.bind(f.store);
  vi.spyOn(f.store, 'transaction').mockImplementationOnce(async fn => {
    const value = await transaction(fn);
    const read = f.store.getPage.bind(f.store);
    vi.spyOn(f.store, 'getPage').mockImplementationOnce(async input => {
      controller.abort();
      await blocked;
      return read(input);
    });
    return value;
  });
  try {
    expect(await f.call({}, controller.signal)).toEqual({ status: 'pending', invocationId: expect.any(String) });
  } finally {
    release();
  }
  expect(await f.read(f.target.id)).toMatchObject({ version: 2 });
});

it('withholds results when a separate input disappears during committed indexing', async () => {
  const f = await setup(undefined, false, false, true);
  f.fixture();
  await f.bind();
  const removed = vi.spyOn(f.vector, 'upsert').mockImplementationOnce(async () => {
    await f.removeReview();
    return [];
  });
  const reply = await f.call();
  expect(removed).toHaveBeenCalled();
  expect(await f.read(f.target.id)).toMatchObject({ version: 2 });
  expect(reply).toEqual({ status: 'pending', invocationId: expect.any(String) });
});

it.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
])('rechecks the submitted target after indexing (later edit: %s, long body: %s)', async (later, longBody) => {
  const f = await setup(undefined, false, false, false, true, longBody);
  f.fixture();
  await f.bind();
  if (later)
    vi.spyOn(f.vector, 'upsert').mockImplementationOnce(async () => {
      await f.store.updatePage({
        id: f.target.id,
        expectedVersion: 2,
        body: 'later',
        provenance: { author: 'agent:b' },
      });
      return [];
    });
  const reply = await f.call();
  expect(await f.read(f.target.id)).toMatchObject({ version: later ? 3 : 2 });
  if (later) expect(reply).toEqual({ status: 'pending', invocationId: expect.any(String) });
  else expect(reply).toMatchObject({ status: 'success', result: 'private reply' });
});
