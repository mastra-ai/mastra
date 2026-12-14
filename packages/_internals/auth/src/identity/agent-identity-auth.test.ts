import { describe, expect, it } from 'vitest';
import { CompositeAuth, MastraAuthProvider } from '../provider';
import type { MastraAuthRequest } from '../types';
import type { AgentIdentity } from './agent-identity';
import { AgentIdentityAuth } from './agent-identity-auth';
import type { VerifiedAgent } from './types';

class DenyingUserAuth extends MastraAuthProvider<{ id: string }> {
  authenticateToken(): Promise<{ id: string } | null> {
    return Promise.resolve(null);
  }

  authorizeUser(): boolean {
    return false;
  }
}

class FakeIdentity {
  async verifyToken(token: string): Promise<VerifiedAgent | null> {
    if (token !== 'agent-token') return null;
    return {
      subject: 'agent:support',
      provider: 'memory',
      agentId: 'support',
      scopes: [],
      claims: {},
    };
  }
}

const request = new Request('http://localhost/api') as unknown as MastraAuthRequest;

describe('AgentIdentityAuth', () => {
  it('does not authorize a caller this provider did not authenticate', async () => {
    const agentAuth = new AgentIdentityAuth({ identity: new FakeIdentity() as unknown as AgentIdentity });
    const human = { id: 'user-1' };

    expect(agentAuth.authorizeUser(human)).toBe(false);
    expect(await new CompositeAuth([new DenyingUserAuth(), agentAuth]).authorizeUser(human, request)).toBe(false);
  });

  it('authorizes only the caller object returned by authenticateToken', async () => {
    const agentAuth = new AgentIdentityAuth({ identity: new FakeIdentity() as unknown as AgentIdentity });
    const caller = await agentAuth.authenticateToken('agent-token', request);

    expect(caller).toMatchObject({ id: 'agent:support', kind: 'agent' });
    expect(agentAuth.authorizeUser(caller)).toBe(true);
    expect(agentAuth.authorizeUser({ ...caller! })).toBe(false);
    expect(await agentAuth.authenticateToken('forged', request)).toBeNull();

    const composite = new CompositeAuth([new DenyingUserAuth(), agentAuth]);
    expect(await composite.authorizeUser(caller, request)).toBe(true);
    expect(await composite.authorizeUser({ id: 'user-1' }, request)).toBe(false);
  });
});
