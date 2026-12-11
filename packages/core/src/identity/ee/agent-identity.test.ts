import { describe, expect, it } from 'vitest';
import { Mastra } from '../../mastra';
import { AgentIdentity } from '.';
import type { AgentIdentityRecord, AgentToken, AgentTokenRequest, VerifiedAgent } from '.';

class InMemoryAgentIdentity extends AgentIdentity {
  readonly provider = 'memory';
  #records = new Map<string, AgentIdentityRecord>();
  #tokens = new Map<string, VerifiedAgent>();

  async register(agent: { id: string }) {
    const existing = this.#records.get(agent.id);
    if (existing) return existing;
    const record = { agentId: agent.id, subject: `agent:${agent.id}`, provider: this.provider };
    this.#records.set(agent.id, record);
    return record;
  }

  async getIdentity(agentId: string) {
    return this.#records.get(agentId) ?? null;
  }

  async getToken(request: AgentTokenRequest): Promise<AgentToken> {
    const record = await this.register({ id: request.agentId });
    const token = `tok-${this.#tokens.size}`;
    this.#tokens.set(token, {
      subject: record.subject,
      provider: this.provider,
      agentId: record.agentId,
      scopes: request.scopes ?? [],
      actingFor: request.onBehalfOf,
      claims: {},
    });
    return { token, tokenType: 'Bearer', expiresAt: new Date(Date.now() + 60_000), scopes: request.scopes };
  }

  async verifyToken(token: string) {
    return this.#tokens.get(token) ?? null;
  }
}

describe('AgentIdentity', () => {
  it('round-trips a delegated token through a provider registered on Mastra', async () => {
    const mastra = new Mastra({ logger: false, identity: new InMemoryAgentIdentity() });
    const identity = mastra.getIdentity()!;

    const first = await identity.register({ id: 'support' });
    expect(await identity.register({ id: 'support' })).toBe(first);

    const { token } = await identity.getToken({
      agentId: 'support',
      scopes: ['tickets:read'],
      onBehalfOf: { id: 'user-1' },
    });
    expect(await identity.verifyToken(token)).toMatchObject({
      agentId: 'support',
      subject: 'agent:support',
      scopes: ['tickets:read'],
      actingFor: { id: 'user-1' },
    });
    expect(await identity.verifyToken('forged')).toBeNull();
  });
});
