import { createHash } from 'node:crypto';
import { KnowledgeConflictError, KnowledgeUnsupportedCapabilityError } from '../storage/domains/knowledge';
import type { KnowledgeStorage } from '../storage/domains/knowledge';

type Ledger = NonNullable<KnowledgeStorage['coordination']>;
export type KnowledgeAudience = { principal: string; destination: string };
export type KnowledgeSubscription = KnowledgeAudience & {
  target: string;
  depth: 'page' | 'subtree' | 'scope';
  operations: string[];
};
export type KnowledgeDeliveryPolicy = (
  tx: KnowledgeStorage,
  audience: KnowledgeAudience,
  pageId: string,
) => Promise<boolean>;
export type KnowledgeOutbox = {
  authorize: KnowledgeDeliveryPolicy;
  recipients?: KnowledgeAudience[];
  cause?: string;
  correlation?: string;
};
type Fact = {
  id: string;
  target: string;
  revision: number;
  actor: string;
  operation: string;
  cause: string;
  correlation: string;
};
type Entry = { fact: Fact; path: string[]; subscription: string | null };
const states = ['queued', 'delivered', 'seen', 'resolved'] as const;
function key(...parts: (string | null)[]) {
  return 'delivery:' + createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}
function stream(a: KnowledgeAudience) {
  if (!a.principal.trim() || !a.destination.trim()) throw new TypeError('Expected an addressed recipient');
  return key('stream', a.principal, a.destination);
}
// Ledger positions are contiguous and immutable. Find the tail without a mutable counter.
async function tail(l: Ledger, prefix: string) {
  let low = 0,
    high = 1;
  while (await l.read(`${prefix}:${high}`)) {
    low = high;
    high *= 2;
  }
  while (high - low > 1) {
    const mid = Math.floor((high + low) / 2);
    if (await l.read(`${prefix}:${mid}`)) low = mid;
    else high = mid;
  }
  return low;
}
async function append(l: Ledger, prefix: string, value: unknown) {
  const seq = (await tail(l, prefix)) + 1;
  if (!(await l.insert(`${prefix}:${seq}`, JSON.stringify(value))))
    throw new KnowledgeConflictError('delivery position');
}
async function placement(tx: KnowledgeStorage, id: string) {
  const ids: string[] = [];
  let current: string | null = id;
  let scope: string | undefined;
  let revision = 0;
  while (current) {
    if (ids.includes(current)) return;
    const page = await tx.getPage({ id: current, read: 'all' });
    if (!page || page.deletedAt) return;
    if (!scope) {
      scope = page.scopeId;
      revision = page.version;
    }
    if (page.scopeId !== scope) return;
    ids.push(current);
    if (current === scope) return { ids, revision };
    current = page.parentId;
  }
}
function subscriptions(target: string) {
  return key('subscriptions', target);
}
export async function enqueueKnowledgeEvent(
  tx: KnowledgeStorage,
  event: Pick<Fact, 'id' | 'actor' | 'operation' | 'target'>,
  options: KnowledgeOutbox,
) {
  const l = tx.coordination!;
  const location = await placement(tx, event.target);
  if (!location) {
    // A delete or merge can remove the target during apply. Never publish a stale reference.
    const target = await tx.getPage({ id: event.target, read: 'all' });
    if (!target || target.deletedAt) return;
    throw new KnowledgeConflictError('event target');
  }
  const fact: Fact = {
    ...event,
    revision: location.revision,
    cause: options.cause ?? event.id,
    correlation: options.correlation ?? event.id,
  };
  await l.insert(key('fact', event.id), JSON.stringify(fact));
  async function enqueue(a: KnowledgeAudience, subscription: string | null, path: string[]) {
    const prefix = stream(a);
    if (!(await options.authorize(tx, { principal: a.principal, destination: a.destination }, event.target))) return;
    const id = key(prefix, event.id, subscription);
    if (!(await l.insert(id, JSON.stringify({ fact, path, subscription })))) return;
    await append(l, prefix, id);
  }
  for (const a of options.recipients ?? []) await enqueue(a, null, location.ids);
  for (const target of location.ids) {
    const prefix = subscriptions(target);
    for (let i = 1; ; i++) {
      const raw = await l.read(`${prefix}:${i}`);
      if (!raw) break;
      const subId: string = JSON.parse(raw);
      if (await l.read(subId + ':removed')) continue;
      const s: KnowledgeSubscription = JSON.parse((await l.read(subId))!);
      if (s.target !== target || (s.operations.length && !s.operations.includes(event.operation))) continue;
      if (s.depth === 'page' && target !== event.target) continue;
      if (s.depth === 'scope' && target !== location.ids.at(-1)) continue;
      const audience = { principal: s.principal, destination: s.destination };
      if (await options.authorize(tx, { ...audience }, target)) await enqueue(audience, subId, location.ids);
    }
  }
}

/** Host binds an authenticated recipient and a current, transaction-local visibility check. */
export function knowledgeInbox(
  store: KnowledgeStorage,
  recipient: KnowledgeAudience,
  authorize: KnowledgeDeliveryPolicy,
) {
  const audience = { principal: recipient.principal, destination: recipient.destination };
  const prefix = stream(audience);
  async function run<T>(fn: (tx: KnowledgeStorage, l: Ledger) => Promise<T>) {
    if (!store.getCapabilities().coordinationV1 || store.coordination)
      throw new KnowledgeUnsupportedCapabilityError('delivery ledger');
    return store.transaction(async tx => {
      if (!tx.coordination) throw new KnowledgeUnsupportedCapabilityError('delivery ledger');
      return fn(tx, tx.coordination);
    });
  }
  function subscriptionId(name: string) {
    if (!name.trim()) throw new TypeError('Expected subscription name');
    return key('subscription', prefix, name);
  }
  async function read(tx: KnowledgeStorage, l: Ledger, id: string) {
    if (!/^delivery:[a-f0-9]{64}$/.test(id)) return;
    const raw = await l.read(id);
    if (!raw || (await l.read(id + ':suppressed'))) return;
    const e: Entry = JSON.parse(raw);
    if (!e.fact) return;
    if (
      key(prefix, e.fact.id, e.subscription) !== id ||
      (e.subscription && (await l.read(e.subscription + ':removed')))
    )
      return;
    if (e.subscription) {
      const sub: KnowledgeSubscription = JSON.parse((await l.read(e.subscription))!);
      if (!(await authorize(tx, { ...audience }, sub.target))) return;
    }
    const now = await placement(tx, e.fact.target);
    if (
      !now ||
      JSON.stringify(now.ids) !== JSON.stringify(e.path) ||
      !(await authorize(tx, { ...audience }, e.fact.target))
    )
      return;
    let index = 0;
    while (index < 3 && (await l.read(id + ':' + states[index + 1]))) index++;
    return { id, event: e.fact.id, target: e.fact.target, revision: e.fact.revision, state: states[index] };
  }
  async function position(l: Ledger) {
    const high = await tail(l, prefix);
    const log = prefix + ':retention';
    const last = await tail(l, log);
    return { high, log, floor: last ? Number(await l.read(`${log}:${last}`)) : 0 };
  }
  async function pending(tx: KnowledgeStorage, l: Ledger, start: number, end: number) {
    const rows = [];
    const acknowledged = await tail(l, prefix + ':ack');
    for (let i = Math.max(start, acknowledged) + 1; i <= end; i++) {
      const raw = await l.read(`${prefix}:${i}`);
      if (!raw) throw new KnowledgeConflictError('missing obligation');
      const row = await read(tx, l, JSON.parse(raw));
      if (row && row.state !== 'resolved' && row.state !== 'seen') rows.push(row);
    }
    return rows;
  }
  return {
    // The replay window can expire; obligations have an independent lifetime.
    expireReplay() {
      return run(async (_, l) => {
        const { high, log, floor } = await position(l);
        if (high > floor) await append(l, log, high);
        return high;
      });
    },
    replay(after: number) {
      return run(async (tx, l) => {
        const { high, floor } = await position(l);
        if (!Number.isSafeInteger(after) || after < 0 || after > high)
          throw new KnowledgeConflictError('invalid cursor');
        if (after < floor) return { status: 'gap' as const };
        return { status: 'ok' as const, high, rows: await pending(tx, l, after, high) };
      });
    },
    watermark() {
      return run(async (_, l) => tail(l, prefix));
    },
    reconcile(mark: number) {
      return run(async (tx, l) => {
        const { high, floor } = await position(l);
        if (!Number.isSafeInteger(mark) || mark < 0 || mark > high)
          throw new KnowledgeConflictError('invalid watermark');
        if (mark < floor) return { status: 'gap' as const };
        return { status: 'ok' as const, high: mark, rows: await pending(tx, l, 0, mark) };
      });
    },
    reserveWake(id: string, destination: string) {
      return run(async (tx, l) => {
        if (destination !== audience.destination) return false;
        const row = await read(tx, l, id);
        if (!row || row.state !== 'delivered') return false;
        const { fact }: Entry = JSON.parse((await l.read(id))!);
        const chain = key('wake', prefix, fact.correlation, fact.operation, fact.target);
        if (!(await l.insert(chain, id)) && (await l.read(chain)) !== id) return false;
        const attempt = await tail(l, id + ':wake');
        if (attempt >= 3) return false;
        await append(l, id + ':wake', fact.cause);
        return true;
      });
    },
    subscribe(name: string, filter: Omit<KnowledgeSubscription, keyof KnowledgeAudience>) {
      const id = subscriptionId(name);
      const s: KnowledgeSubscription = {
        ...audience,
        target: filter.target,
        depth: filter.depth,
        operations: [...new Set(filter.operations)].sort(),
      };
      return run(async (tx, l) => {
        const path = await placement(tx, s.target);
        if (
          !path ||
          !['page', 'subtree', 'scope'].includes(s.depth) ||
          (s.depth === 'scope' && path.ids.length !== 1) ||
          !(await authorize(tx, { ...audience }, s.target))
        )
          throw new KnowledgeConflictError('subscription');
        const encoded = JSON.stringify(s);
        if (await l.insert(id, encoded)) await append(l, subscriptions(s.target), id);
        else if ((await l.read(id)) !== encoded || (await l.read(id + ':removed')))
          throw new KnowledgeConflictError('subscription');
        return id;
      });
    },
    unsubscribe(name: string) {
      const id = subscriptionId(name);
      return run(async (_, l) => {
        if (await l.read(id)) await l.insert(id + ':removed', '1');
      });
    },
    read(id: string) {
      return run((tx, l) => read(tx, l, id));
    },
    next() {
      return run(async (tx, l) => {
        let cursor = await tail(l, prefix + ':ack');
        for (;;) {
          const raw = await l.read(`${prefix}:${cursor + 1}`);
          if (!raw) return;
          const id: string = JSON.parse(raw);
          const row = await read(tx, l, id);
          if (row) {
            if (row.state === 'queued') await l.insert(id + ':delivered', '1');
            return { ...row, state: 'delivered' as const };
          }
          await l.insert(id + ':suppressed', '1');
          await l.insert(`${prefix}:ack:${++cursor}`, 'suppressed');
        }
      });
    },
    acknowledge(id: string) {
      return run(async (tx, l) => {
        const row = await read(tx, l, id);
        if (!row || row.state === 'queued') return false;
        if (row.state !== 'delivered') return true;
        const seq = (await tail(l, prefix + ':ack')) + 1;
        if ((await l.read(`${prefix}:${seq}`)) !== JSON.stringify(id)) return false;
        await l.insert(id + ':seen', '1');
        return l.insert(`${prefix}:ack:${seq}`, id);
      });
    },
    resolve(id: string) {
      return run(async (tx, l) => {
        const row = await read(tx, l, id);
        if (!row || row.state === 'queued' || row.state === 'delivered') return false;
        await l.insert(id + ':resolved', '1');
        return true;
      });
    },
  };
}
