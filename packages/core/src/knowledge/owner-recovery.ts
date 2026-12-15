import { isDeepStrictEqual } from 'node:util';
import { KnowledgeConflictError, KnowledgeUnsupportedCapabilityError } from '../storage/domains/knowledge';
import type { KnowledgeStorage } from '../storage/domains/knowledge';
import type { KnowledgeOwnerTicket } from './owner-transport';

type Entry = {
  ticket: KnowledgeOwnerTicket;
  issued?: string;
  cancelled?: boolean;
  interrupted?: boolean;
  receipt?: string;
};
type Ledger = NonNullable<KnowledgeStorage['coordination']>;

/** Trusted single-broker journal. An issue record is a spend, not proof of an external effect. */
export class KnowledgeOwnerRecovery {
  constructor(private readonly store: KnowledgeStorage) {
    const capabilities = store.getCapabilities();
    if (!capabilities.supportsTransactions || !capabilities.coordinationV1 || store.coordination)
      throw new KnowledgeUnsupportedCapabilityError('owner recovery');
  }

  private async change(id: string, update?: (entry: Entry) => Partial<Entry>) {
    return this.store.transaction(async tx => {
      const ledger = tx.coordination;
      if (!ledger) throw new KnowledgeUnsupportedCapabilityError('owner recovery');
      const key = `owner:${id}:`;
      const raw = await ledger.read(key + 'ticket');
      if (!raw) throw new KnowledgeConflictError('unknown invocation');
      const entry: Entry = {
        ticket: JSON.parse(raw),
        issued: (await ledger.read(key + 'issued')) || undefined,
        interrupted: !!(await ledger.read(key + 'interrupted')),
        cancelled: !!(await ledger.read(key + 'cancelled')),
        receipt: (await ledger.read(key + 'receipt')) || undefined,
      };
      if (update) {
        const changes = update(entry);
        for (const [field, value] of Object.entries(changes)) await insert(ledger, key + field, String(value));
        Object.assign(entry, changes);
      }
      return entry;
    });
  }

  async queue(ticket: KnowledgeOwnerTicket) {
    const encoded = JSON.stringify(ticket);
    const key = `owner:${ticket.invocationId}:ticket`;
    await this.store.transaction(async tx => {
      if (!tx.coordination) throw new KnowledgeUnsupportedCapabilityError('owner recovery');
      await insert(tx.coordination, key, encoded);
    });
  }

  issue(ticket: KnowledgeOwnerTicket, current: () => boolean) {
    const request = structuredClone(ticket);
    return this.change(request.invocationId, entry => {
      if (
        entry.issued ||
        entry.cancelled ||
        entry.interrupted ||
        !isDeepStrictEqual({ ...entry.ticket, generation: request.generation }, request) ||
        Date.now() >= request.deadline ||
        !current()
      )
        throw new KnowledgeConflictError('owner issue');
      return { issued: request.generation };
    });
  }

  inspect(id: string) {
    return this.change(id);
  }

  interrupt(id: string, cancelled: boolean) {
    if (cancelled) return this.cancel(id);
    return this.change(id, entry => (entry.interrupted || entry.receipt ? {} : { interrupted: true }));
  }

  cancel(id: string) {
    return this.change(id, entry => (entry.cancelled || entry.receipt ? {} : { cancelled: true }));
  }

  /** Only the host may attest an independently verified receipt for the issuing generation. */
  reconcile(id: string, generation: string, receipt: string, current?: () => boolean) {
    return this.change(id, entry => {
      if (
        !receipt.trim() ||
        (current && (!current() || entry.cancelled || entry.interrupted)) ||
        !entry.issued ||
        entry.issued !== generation ||
        (entry.receipt && entry.receipt !== receipt)
      )
        throw new KnowledgeConflictError('owner receipt');
      return entry.receipt ? {} : { receipt };
    });
  }
}

async function insert(ledger: Ledger, key: string, value: string) {
  if (!(await ledger.insert(key, value))) throw new KnowledgeConflictError('owner invocation');
}
