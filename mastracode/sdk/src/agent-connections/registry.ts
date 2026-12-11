import type { RequestContext } from '@mastra/core/request-context';
import type { AgentConnectionContext } from './thread-state.js';
import { readAgentConnections } from './thread-state.js';
import type { AgentPeerIdentity, AgentPeerView, ConnectedAgentPeer } from './types.js';

type NormalizedAgentPeerIdentity = Omit<AgentPeerIdentity, 'id' | 'agentId'> & {
  id: string;
  agentId: string;
  /** Carried through normalization so {@link isSelf} can drop our own advertisements. */
  selfAdvertised?: boolean;
};

export const AGENT_CONNECTIONS_DISCOVERY_CONTEXT_KEY = 'mastracode.agentConnectionPeers';
export const PEER_PRESENCE_GRACE_MS = 60_000;

type PeerDiscoverySource = (context: AgentConnectionContext) => Promise<AgentPeerIdentity[]> | AgentPeerIdentity[];

export interface AgentConnectionRegistryOptions {
  now?: () => number;
  listPeers?: PeerDiscoverySource;
}

export class AgentConnectionRegistry {
  readonly #now: () => number;
  readonly #listPeers?: PeerDiscoverySource;
  readonly #sightings = new Map<string, { peer: NormalizedAgentPeerIdentity; lastSeenAt: number }>();

  lastSeenPeer(id: string): AgentPeerView | undefined {
    const sighting = this.#sightings.get(id);
    if (!sighting) return undefined;
    if (this.#now() - sighting.lastSeenAt > PEER_PRESENCE_GRACE_MS) {
      this.#sightings.delete(id);
      return undefined;
    }
    return discoveredPeerToView(sighting.peer);
  }

  constructor(options: AgentConnectionRegistryOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#listPeers = options.listPeers;
  }

  async discoverPeers(context: AgentConnectionContext): Promise<AgentPeerView[]> {
    const discovered = await this.#discover(context);
    const now = this.#now();
    for (const peer of discovered) {
      if (isSelf(peer, context)) this.#sightings.delete(peer.id);
      else this.#sightings.set(peer.id, { peer, lastSeenAt: now });
    }
    for (const [id, sighting] of this.#sightings) {
      if (now - sighting.lastSeenAt > PEER_PRESENCE_GRACE_MS) this.#sightings.delete(id);
    }
    return [...this.#sightings.values()]
      .map(({ peer }) => peer)
      .filter(peer => !isSelf(peer, context))
      .map(peer => discoveredPeerToView(peer))
      .sort(comparePeers);
  }

  async listPeers(context: AgentConnectionContext, savedPeers?: ConnectedAgentPeer[]): Promise<AgentPeerView[]> {
    const saved = savedPeers ?? (await readAgentConnections(context));
    const discovered = await this.discoverPeers(context);
    const byId = new Map<string, AgentPeerView>(discovered.map(peer => [peer.id, peer]));

    for (const peer of saved) {
      const canonicalId = stablePeerId(peer);
      const discoveredPeer = peer.id === canonicalId ? byId.get(peer.id) : undefined;
      if (discoveredPeer && sameEndpoint(peer, discoveredPeer)) {
        byId.set(peer.id, {
          ...discoveredPeer,
          relationship: 'saved',
          displayStatus: 'connected',
          canAttemptSend: true,
          connectedAt: peer.connectedAt,
        });
      } else {
        byId.set(peer.id, savedPeerToAbsentView(peer));
      }
    }

    return [...byId.values()].sort(comparePeers);
  }

  async connectedPeers(context: AgentConnectionContext, savedPeers?: ConnectedAgentPeer[]): Promise<AgentPeerView[]> {
    return (await this.listPeers(context, savedPeers)).filter(peer => peer.relationship === 'saved');
  }

  async #discover(context: AgentConnectionContext): Promise<NormalizedAgentPeerIdentity[]> {
    const sources = await Promise.allSettled([
      Promise.resolve().then(() => this.#discoverFromInjectedSource(context)),
      Promise.resolve().then(() => discoverFromCoreAgent(context)),
      Promise.resolve().then(() => discoverFromRequestContext(context.requestContext)),
      Promise.resolve().then(() => discoverFromEnv()),
    ]);
    const byId = new Map<string, NormalizedAgentPeerIdentity>();
    for (const source of sources) {
      if (source.status === 'rejected') continue;
      for (const peer of source.value) {
        const normalized = normalizePeerIdentity(peer, this.#now());
        if (normalized) byId.set(normalized.id, normalized);
      }
    }
    if (byId.size === 0) {
      const rejected = sources.find(source => source.status === 'rejected');
      if (rejected) throw rejected.reason;
    }
    return [...byId.values()].sort(comparePeers);
  }

  async #discoverFromInjectedSource(context: AgentConnectionContext): Promise<AgentPeerIdentity[]> {
    if (!this.#listPeers) return [];
    return this.#listPeers(context);
  }
}

export function stablePeerId(peer: Omit<AgentPeerIdentity, 'id'> & { id?: string }): string {
  return [peer.agentId ?? 'code-agent', peer.resourceId, peer.threadId].map(part => encodeURIComponent(part)).join(':');
}

function normalizePeerIdentity(peer: unknown, now: number): NormalizedAgentPeerIdentity | undefined {
  if (!peer || typeof peer !== 'object') return;
  const candidate = peer as Partial<AgentPeerIdentity>;
  if (!candidate.resourceId || !candidate.threadId) return;
  const agentId = candidate.agentId ?? 'code-agent';
  const id = stablePeerId({ agentId, resourceId: candidate.resourceId, threadId: candidate.threadId });
  if (candidate.id && candidate.id !== id) return;
  return {
    id,
    agentId,
    resourceId: candidate.resourceId,
    threadId: candidate.threadId,
    label: candidate.label,
    title: candidate.title,
    mode: candidate.mode,
    pid: candidate.pid,
    lastSeenAt: typeof candidate.lastSeenAt === 'number' ? candidate.lastSeenAt : now,
    ...((peer as { selfAdvertised?: unknown }).selfAdvertised === true ? { selfAdvertised: true } : {}),
  };
}

function discoveredPeerToView(peer: NormalizedAgentPeerIdentity): AgentPeerView {
  const { selfAdvertised: _selfAdvertised, ...identity } = peer;
  return {
    ...identity,
    relationship: 'none',
    presence: 'advertised',
    displayStatus: 'discovered',
    canAttemptSend: true,
  };
}

function savedPeerToAbsentView(peer: ConnectedAgentPeer): AgentPeerView {
  return {
    id: peer.id,
    agentId: peer.agentId ?? 'code-agent',
    resourceId: peer.resourceId,
    threadId: peer.threadId,
    label: peer.label,
    title: peer.title,
    mode: peer.mode,
    relationship: 'saved',
    presence: 'absent',
    displayStatus: 'saved',
    canAttemptSend: stablePeerId(peer) === peer.id,
    pid: peer.pid,
    connectedAt: peer.connectedAt,
    lastSeenAt: peer.lastSeenAt,
  };
}

function sameEndpoint(a: AgentPeerIdentity, b: AgentPeerIdentity): boolean {
  return (
    (a.agentId ?? 'code-agent') === (b.agentId ?? 'code-agent') &&
    a.resourceId === b.resourceId &&
    a.threadId === b.threadId
  );
}

async function discoverFromCoreAgent(context: AgentConnectionContext): Promise<AgentPeerIdentity[]> {
  if (!context.runtimeAgent?.discoverThreadPeers) return [];
  const peers = await context.runtimeAgent.discoverThreadPeers({ timeoutMs: 100 });
  if (!Array.isArray(peers)) return [];
  return peers.filter(isPeerLike).map(peer => {
    const candidate = peer as AgentPeerIdentity & { metadata?: { mode?: unknown } };
    const metadata = (peer as { metadata?: unknown }).metadata;
    const mode =
      metadata && typeof metadata === 'object' && typeof (metadata as { mode?: unknown }).mode === 'string'
        ? (metadata as { mode: string }).mode
        : candidate.mode;
    return { ...candidate, mode };
  });
}

function discoverFromRequestContext(requestContext: RequestContext | undefined): AgentPeerIdentity[] {
  const value = requestContext?.get(AGENT_CONNECTIONS_DISCOVERY_CONTEXT_KEY);
  if (Array.isArray(value)) return value.filter(isPeerLike) as AgentPeerIdentity[];
  if (value && typeof value === 'object') {
    const peers = (value as { peers?: unknown }).peers;
    if (Array.isArray(peers)) return peers.filter(isPeerLike) as AgentPeerIdentity[];
  }
  return [];
}

function discoverFromEnv(): AgentPeerIdentity[] {
  const raw = process.env.MASTRACODE_AGENT_CONNECTION_PEERS;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    const peers = Array.isArray(parsed) ? parsed : (parsed as { peers?: unknown })?.peers;
    return Array.isArray(peers) ? (peers.filter(isPeerLike) as AgentPeerIdentity[]) : [];
  } catch {
    return [];
  }
}

function isPeerLike(value: unknown): boolean {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as AgentPeerIdentity).resourceId === 'string' &&
    typeof (value as AgentPeerIdentity).threadId === 'string'
  );
}

function isSelf(peer: NormalizedAgentPeerIdentity, context: AgentConnectionContext): boolean {
  // A session keeps every thread it has loaded advertised, so a thread of ours
  // that is no longer current still comes back from discovery — tagged as our own
  // by the agent that published it. Comparing only the current thread would
  // surface the others as peers a user could "connect" to.
  if (peer.selfAdvertised) return true;
  return (
    (peer.agentId ?? 'code-agent') === (context.agent?.agentId ?? 'code-agent') &&
    peer.resourceId === context.agent?.resourceId &&
    peer.threadId === context.agent?.threadId
  );
}

function comparePeers(a: { id: string }, b: { id: string }): number {
  return a.id.localeCompare(b.id);
}
