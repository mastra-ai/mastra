import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { KnowledgeActionBinding } from '../storage/domains/knowledge/pages';
import { KnowledgeActions } from './bindings';
import type { KnowledgeActionContext } from './dispatch';
import type { KnowledgeImporterBase } from './importers/define';
import type { KnowledgeOwnerRecovery } from './owner-recovery';

export class OwnerOutcomePending extends Error {}
export type KnowledgeOwnerCapability = Pick<
  KnowledgeActionBinding,
  'id' | 'pageId' | 'definition' | 'revision' | 'instanceId'
>;
export type KnowledgeOwnerTicket = {
  owner: string;
  generation: string;
  capability: KnowledgeOwnerCapability;
  invocationId: string;
  deadline: number;
};
type Payload = Omit<KnowledgeActionContext, 'knowledge' | 'signal' | 'submission' | 'delegate' | 'writer'>;
type Send = (ticket: KnowledgeOwnerTicket, signal: AbortSignal) => Promise<unknown>;
type Channel = { generation: string; send: Send; closed: AbortController };
function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('Execution owner unavailable.');
}

/** Only the trusted service may attach an authenticated channel. Keep redemption on that same channel. */
export class KnowledgeOwnerTransport {
  constructor(readonly recovery?: KnowledgeOwnerRecovery) {}
  private readonly channels = new Map<string, Channel>();
  private readonly pending = new Map<
    string,
    { ticket: KnowledgeOwnerTicket; redeem: () => Promise<Payload>; issued: boolean }
  >();
  connect(owner: string, send: Send) {
    const generation = randomUUID();
    const channel = { generation, send, closed: new AbortController() };
    this.channels.get(owner)?.closed.abort();
    this.channels.set(owner, channel);
    return {
      generation,
      disconnect: () => {
        if (this.channels.get(owner) === channel) this.channels.delete(owner);
        channel.closed.abort();
      },
      redeem: async (ticket: KnowledgeOwnerTicket) => {
        const entry = this.pending.get(ticket.invocationId);
        check(
          this.channels.get(owner) === channel &&
            ticket.owner === owner &&
            ticket.generation === generation &&
            entry &&
            !entry.issued &&
            isDeepStrictEqual(ticket, entry.ticket),
        );
        this.pending.delete(ticket.invocationId);
        const payload = await entry.redeem();
        check(this.channels.get(owner) === channel && Date.now() < entry.ticket.deadline);
        entry.issued = true;
        return payload;
      },
    };
  }
  async dispatch(binding: KnowledgeActionBinding, context: KnowledgeActionContext, authorized: () => Promise<boolean>) {
    const owner = binding.owner;
    check(owner);
    let channel = this.channels.get(owner);
    check(channel);
    const { id, pageId, revision, instanceId } = binding;
    const definition = binding.definition.slice(6);
    const { invocationId, deadline, signal, args, reason, caller, config, bindingId } = context;
    const ticket = {
      owner,
      generation: channel.generation,
      capability: { id, pageId, definition, revision, instanceId },
      invocationId,
      deadline,
    };
    const journal = this.recovery;
    if (journal) await journal.queue(ticket);
    try {
      while (channel) {
        const active: Channel = channel;
        const attempt = { ...ticket, generation: active.generation };
        const stopped = AbortSignal.any([signal, active.closed.signal]);
        const entry = {
          ticket: attempt,
          issued: false,
          redeem: async () => {
            check(await authorized());
            stopped.throwIfAborted();
            if (journal) await journal.issue(attempt, () => !stopped.aborted && this.channels.get(owner) === active);
            stopped.throwIfAborted();
            return structuredClone({ invocationId, deadline, args, reason, caller, config, bindingId, pageId });
          },
        };
        this.pending.set(invocationId, entry);
        try {
          stopped.throwIfAborted();
          const interrupted = new Promise<never>((_, reject) =>
            stopped.addEventListener('abort', () => reject(stopped.reason), { once: true }),
          );
          const output = await Promise.race([active.send(structuredClone(attempt), stopped), interrupted]);
          check(entry.issued && this.channels.get(owner) === active && Date.now() < deadline && !signal.aborted);
          if (journal) await journal.reconcile(invocationId, active.generation, invocationId, () => !stopped.aborted);
          check(!stopped.aborted);
          return output;
        } catch (error) {
          const replacement = this.channels.get(owner);
          if (
            !journal ||
            !replacement ||
            replacement === active ||
            signal.aborted ||
            Date.now() >= deadline ||
            (await journal.inspect(invocationId)).issued
          )
            throw error;
          channel = replacement;
        } finally {
          this.pending.delete(invocationId);
        }
      }
      throw new Error('Execution owner unavailable.');
    } catch (error) {
      if (journal) {
        const state = await journal.interrupt(invocationId, signal.aborted).catch(() => undefined);
        if (!state || state.issued) throw new OwnerOutcomePending();
      }
      throw error;
    }
  }
}

/** Destination side. The channel, enrollment and capability list come from the host, not tool arguments. */
export function knowledgeOwnerEndpoint(
  owner: string,
  generation: string,
  capabilities: readonly KnowledgeOwnerCapability[],
  importers: readonly KnowledgeImporterBase[],
  redeem: (ticket: KnowledgeOwnerTicket) => Promise<Payload>,
) {
  const registry = new KnowledgeActions(importers);
  const allowed = structuredClone(capabilities);
  return async (input: KnowledgeOwnerTicket) => {
    const ticket = structuredClone(input);
    const { capability, deadline, invocationId } = ticket;
    check(
      ticket.owner === owner && ticket.generation === generation && allowed.some(c => isDeepStrictEqual(c, capability)),
    );
    const action = registry.resolve(capability);
    const remaining = deadline - Date.now();
    check(action && remaining > 0);
    const signal = AbortSignal.timeout(Math.min(remaining, action.timeoutMs));
    const payload = await redeem(structuredClone(ticket));
    check(
      payload.invocationId === invocationId &&
        payload.pageId === capability.pageId &&
        payload.bindingId === capability.id &&
        payload.deadline === deadline &&
        Date.now() < deadline,
    );
    signal.throwIfAborted();
    return action.execute({
      ...payload,
      signal,
      knowledge: {
        read: async () => {
          throw new Error('Remote reads are not enabled.');
        },
      },
    });
  };
}
