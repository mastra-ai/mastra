import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { KnowledgeActionBinding } from '../storage/domains/knowledge/pages';
import { KnowledgeActions } from './bindings';
import type { KnowledgeActionContext } from './dispatch';
import type { KnowledgeImporterBase } from './importers/define';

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
type Payload = Omit<KnowledgeActionContext, 'knowledge' | 'signal' | 'submission' | 'delegate'>;
type Send = (ticket: KnowledgeOwnerTicket, signal: AbortSignal) => Promise<unknown>;
function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('Execution owner unavailable.');
}

/** Only the trusted service may attach an authenticated channel. Keep redemption on that same channel. */
export class KnowledgeOwnerTransport {
  private readonly channels = new Map<string, { generation: string; send: Send }>();
  private readonly pending = new Map<
    string,
    { ticket: KnowledgeOwnerTicket; redeem: () => Promise<Payload>; issued: boolean }
  >();
  connect(owner: string, send: Send) {
    const generation = randomUUID();
    const channel = { generation, send };
    this.channels.set(owner, channel);
    return {
      generation,
      disconnect: () => {
        if (this.channels.get(owner) === channel) this.channels.delete(owner);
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
    const channel = this.channels.get(owner);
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
    const entry = {
      ticket,
      issued: false,
      redeem: async () => {
        check(await authorized());
        signal.throwIfAborted();
        return structuredClone({ invocationId, deadline, args, reason, caller, config, bindingId, pageId });
      },
    };
    this.pending.set(invocationId, entry);
    const clear = () => this.pending.delete(invocationId);
    signal.addEventListener('abort', clear, { once: true });
    try {
      signal.throwIfAborted();
      const output = await channel.send(structuredClone(ticket), signal);
      check(entry.issued && this.channels.get(owner) === channel && Date.now() < deadline && !signal.aborted);
      return output;
    } finally {
      clear();
      signal.removeEventListener('abort', clear);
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
    check(action && remaining > 0 && remaining <= action.timeoutMs);
    const signal = AbortSignal.timeout(remaining);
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
