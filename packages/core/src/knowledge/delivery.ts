import { SignalProvider } from '../signals/signal-provider';
import type { knowledgeInbox } from './subscriptions';

export type KnowledgeWakeTarget = {
  resourceId: string;
  threadId: string;
  scopes: string[];
  ifActive: 'deliver' | 'persist';
  ifIdle: 'wake' | 'persist';
};

/** A wake is a hint. Only the recipient can acknowledge the durable entry. */
export class KnowledgeSignalProvider extends SignalProvider {
  readonly id = 'knowledge-delivery';
  readonly #target: KnowledgeWakeTarget;
  constructor(target: KnowledgeWakeTarget) {
    super();
    if (
      !target.resourceId.trim() ||
      !target.threadId.trim() ||
      !['deliver', 'persist'].includes(target.ifActive) ||
      !['wake', 'persist'].includes(target.ifIdle) ||
      !Array.isArray(target.scopes)
    )
      throw new TypeError('Expected explicit wake target and policies');
    this.#target = structuredClone(target);
  }
  get destination() {
    return JSON.stringify([this.#target.resourceId, this.#target.threadId]);
  }
  async wake(inbox: ReturnType<typeof knowledgeInbox>, id: string) {
    const agent = this.agent;
    if (!agent) throw new Error('Connect an agent before delivery');
    if (!(await inbox.reserveWake(id, this.destination))) return false;
    const current = await inbox.read(id);
    if (current?.state !== 'delivered') return false;
    const { resourceId, threadId, ifActive, ifIdle, scopes } = this.#target;
    const signal = agent.sendSignal(
      { type: 'reactive', id, contents: 'Check your Knowledge inbox.' },
      { resourceId, threadId, scopes: [...scopes], ifActive: { behavior: ifActive }, ifIdle: { behavior: ifIdle } },
    );
    const accepted = await signal.accepted;
    if (accepted.action === 'persist') await signal.persisted;
    return accepted.action !== 'blocked' && accepted.action !== 'discard';
  }
}
