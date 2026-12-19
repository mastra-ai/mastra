import { randomUUID } from 'node:crypto';
import type { KnowledgeStorage } from '../storage/domains/knowledge';
import { KnowledgeUnsupportedCapabilityError } from '../storage/domains/knowledge/base';
import { ensure, hash, recoveryRows } from '../storage/domains/knowledge/recovery-rows';
import type { Plan, Pin, Group } from '../storage/domains/knowledge/recovery-rows';
import { requireLedger, tenantRows } from '../storage/domains/knowledge/withdrawal-ledger';
import { Erasure } from './erasure';
import type { PurgeHost } from './erasure';
import { refreshKnowledgeLinksTo, syncKnowledgePageBodyLinks } from './links';

/** The independent authority must drain writers and fence lease/config changes through commit.
 * policy checks the named session, independent generation and rewind protection; verifyMembers
 * checks declarations, stamp visibility and item schemas. Pin authorization includes every audience. */
interface Authority extends PurgeHost {
  withRecoveryFence<T>(run: () => Promise<T>): Promise<T>;
  writerGuard(tx: KnowledgeStorage): Promise<void>;
  policy(actor: string, stamp: Plan['stamp']): Promise<string>;
  verifyMembers(tx: KnowledgeStorage, plan: Plan): Promise<boolean>;
  allowPin(tx: KnowledgeStorage, pin: Pin): Promise<boolean>;
}
type Context = {
  tx: KnowledgeStorage;
  ledger: ReturnType<typeof requireLedger>;
  rows: ReturnType<typeof recoveryRows>;
  stamp: Plan['stamp'];
  policy: string;
};
type Preview = { job: string; id: string; expires: number; counts: Record<string, number> };
function counts(p: Plan) {
  return { pages: p.pages.length, notes: p.notes.length, items: p.items.length, pins: p.pins.length };
}
const page = (id: string) => ({ kind: 'page' as const, id });

/** Host only. No registration on tools, remote operations or automatic deletion paths. */
export class Restore {
  private readonly purge: Erasure;
  constructor(private readonly host: Authority) {
    this.purge = new Erasure(host);
  }
  async init() {
    await this.host.store.transaction(async tx => {
      await tx.lockStructure();
      const ledger = requireLedger(tx);
      const rows = recoveryRows(ledger);
      if (!this.host.withRecoveryFence) throw new KnowledgeUnsupportedCapabilityError('recovery fence');
      await rows.init();
    });
  }
  private run<T>(actor: string, fn: (context: Context) => Promise<T>) {
    const h = this.host;
    return h.withRecoveryFence(() =>
      h.store.transaction(async tx => {
        ensure(actor && (await h.authorize(actor)));
        await tx.lockStructure();
        ensure(tx.importers);
        const { generation, activePath } = await tx.importers.lockWriterGuard('update');
        await h.writerGuard(tx);
        const ledger = requireLedger(tx).inTransaction(tx, h.resolve);
        const stamp = await ledger.readStamp();
        ensure(stamp.namespaceId === h.namespaceId);
        const readPolicy = async () => {
          const revision = await h.policy(actor, stamp);
          ensure(revision && h.org && h.instance);
          return hash([h.org, h.instance, stamp.namespaceId, revision, generation, activePath]);
        };
        const policy = await readPolicy();
        const rows = recoveryRows(ledger);
        await rows.lock();
        await rows.expire();
        const result = await fn({ tx, ledger, stamp, policy, rows });
        await ledger.assertCurrent(stamp);
        ensure((await h.authorize(actor)) && (await readPolicy()) === policy);
        return result;
      }),
    );
  }
  private async check(c: Context, p: Plan) {
    ensure(p.expires > Date.now() && p.policy === c.policy);
    await c.ledger.assertCurrent(p.stamp);
    for (let i = 0; i < p.refs.length; i += 500) await c.ledger.check(p.refs.slice(i, i + 500));
    await this.purge.checkIncoming(c.tx, c.stamp, p.refs);
    const parents = await c.rows.parents(p.pages[0]!);
    ensure(hash(parents) === hash(p.ancestors));
    const inventory = await c.rows.inventory(p.pages.map(v => v.id));
    ensure(inventory.digest === p.digest);
    ensure(await this.host.verifyMembers(c.tx, p));
  }
  async plan(actor: string, root: string, expectedVersion: number, expires: number) {
    return this.run(actor, async c => {
      const pages = await c.rows.tree(root);
      ensure(pages[0]!.version === expectedVersion && Number.isSafeInteger(expires));
      const ancestors = await c.rows.parents(pages[0]!);
      const inventory = await c.rows.inventory(pages.map(p => p.id));
      const refs = [
        ...[...pages, ...ancestors].map(p => page(p.id)),
        ...inventory.notes.map(n => ({ kind: 'note' as const, id: n.id })),
        ...inventory.items.map(i => ({ kind: 'item' as const, id: i.sequenceId, externalId: i.externalId })),
      ];
      const p = {
        ...inventory,
        pages,
        ancestors,
        actor,
        root,
        expires,
        refs,
        stamp: c.stamp,
        policy: c.policy,
        done: 0,
      };
      await this.check(c, p);
      const versions = [...pages, ...ancestors, ...p.notes, ...p.items];
      const live = refs.flatMap((entity, index) => {
        const member = versions[index]!;
        if (entity.kind === 'item' && member.pageId) {
          ensure(!member.deletedAt && pages.some(v => v.id === member.pageId && v.parentId === entity.id));
          return [];
        }
        return [{ entity, version: member.version, namespaceId: c.stamp.namespaceId }];
      });
      for (let i = 0; i < live.length; i += 1000) {
        const receipts = await c.ledger.readReceipts({ stamp: c.stamp, refs: live.slice(i, i + 1000) });
        ensure(receipts.every(r => r.state === 'live'));
      }
      return c.rows.create(p);
    });
  }
  async remove(actor: string, id: string, limit = 1000) {
    return this.run(actor, async c => {
      const g = await c.rows.get(id);
      const p = g.payload;
      ensure(p && actor === p.actor && Number.isInteger(limit) && limit > 0 && limit <= 1000);
      await this.check(c, p);
      if (g.status === 'complete') return 'complete';
      ensure(g.status === 'pending');
      const end = Math.min(p.done + limit, p.pages.length);
      while (p.done < end) {
        const v = p.pages[p.pages.length - 1 - p.done]!;
        const row = await c.tx.deletePage({ id: v.id, expectedVersion: v.version, deletedBy: actor });
        ensure(row.deletedAt && row.version === v.version + 1);
        p.done++;
      }
      p.digest = (await c.rows.inventory(p.pages.map(v => v.id))).digest;
      const status = p.done === p.pages.length ? 'complete' : 'pending';
      await c.rows.save(id, p, status);
      return status;
    });
  }
  async preview(actor: string, id: string): Promise<Preview> {
    return this.run(actor, async c => {
      const g = await c.rows.get(id);
      ensure(g.status === 'complete');
      const p = g.payload;
      await this.check(c, p);
      const preview = {
        id: randomUUID(),
        actor,
        expires: Math.min(p.expires, Date.now() + 300000),
        policy: c.policy,
        stamp: c.stamp,
      };
      await c.rows.preview(id, preview);
      return { job: id, id: preview.id, expires: preview.expires, counts: counts(p) };
    });
  }
  async confirm(actor: string, preview: Preview, request: string) {
    return this.run(actor, async c => {
      ensure(request && request.length <= 256);
      const { org, instance } = this.host;
      const binding = hash([org, instance, actor, preview]);
      const prior = await c.rows.retry(request, binding);
      if (prior) return prior;
      const g = await c.rows.get(preview.job);
      const p = g.payload;
      ensure(
        g.status === 'complete' &&
          g.preview?.id === preview.id &&
          g.preview.actor === actor &&
          g.preview.expires === preview.expires &&
          g.preview.policy === c.policy &&
          hash(counts(p)) === hash(preview.counts),
      );
      await c.ledger.assertCurrent(g.preview.stamp);
      await this.check(c, p);
      ensure(g.preview.expires > Date.now());
      const inventory = await tenantRows.get(c.ledger)!.erasure!(
        p.pages.map(v => v.id),
        false,
      );
      for (const manifest of this.host.manifests) {
        ensure(manifest.store === this.host.store);
        await manifest.queueErasure(c.tx, inventory);
      }
      await c.rows.restore(p, actor);
      const restored = [];
      for (const v of p.pages) {
        const row = await c.tx.getPage({ id: v.id, read: 'all' });
        ensure(row && !row.deletedAt && row.version === v.version + 2);
        await c.ledger.capture(page(v.id));
        await syncKnowledgePageBodyLinks(c.tx, row);
        restored.push(row);
      }
      await refreshKnowledgeLinksTo(c.tx, restored);
      for (const pin of p.pins) if (await this.host.allowPin(c.tx, pin)) await c.rows.pin(pin);
      const receipt = { job: g.id, time: Date.now(), counts: counts(p) };
      ensure(receipt.time < g.preview.expires);
      await c.rows.finish(g.id, actor, request, binding, receipt);
      return receipt;
    });
  }
  async capture(tx: KnowledgeStorage, id: string) {
    const g: Group = await recoveryRows(requireLedger(tx)).get(id);
    ensure(g.status === 'complete');
    const p = g.payload;
    return {
      id,
      root: p.root,
      complete: true,
      revision: p.digest,
      pages: p.pages.map(v => ({ id: v.id, version: v.version + 1 })),
      aliases: [],
    };
  }
}
