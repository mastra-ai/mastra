import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearLicenseCache, isLicenseValid, startLicenseValidation } from '../ee';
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
  async verifyToken({ token }: { token: string }): Promise<VerifiedAgent | null> {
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
    const agentAuth = new AgentIdentityAuth({
      audience: 'test',
      identity: new FakeIdentity() as unknown as AgentIdentity,
    });
    const human = { id: 'user-1' };

    expect(agentAuth.authorizeUser(human)).toBe(false);
    expect(await new CompositeAuth([new DenyingUserAuth(), agentAuth]).authorizeUser(human, request)).toBe(false);
  });

  it('authorizes only the caller object returned by authenticateToken', async () => {
    const agentAuth = new AgentIdentityAuth({
      audience: 'test',
      identity: new FakeIdentity() as unknown as AgentIdentity,
    });
    const caller = await agentAuth.authenticateToken('agent-token', request);

    expect(caller).toMatchObject({ id: 'agent:support', kind: 'agent' });
    expect(agentAuth.authorizeUser(caller)).toBe(true);
    expect(agentAuth.authorizeUser({ ...caller! })).toBe(false);
    expect(await agentAuth.authenticateToken('forged', request)).toBeNull();

    const composite = new CompositeAuth([new DenyingUserAuth(), agentAuth]);
    expect(await composite.authorizeUser(caller, request)).toBe(true);
    expect(await composite.authorizeUser({ id: 'user-1' }, request)).toBe(false);
  });

  it('accepts a token while license validation is pending and denies it after rejection', async () => {
    const previous = {
      NODE_ENV: process.env.NODE_ENV,
      MASTRA_DEV: process.env.MASTRA_DEV,
      MASTRA_LICENSE_KEY: process.env.MASTRA_LICENSE_KEY,
      MASTRA_EE_LICENSE: process.env.MASTRA_EE_LICENSE,
    };
    process.env.NODE_ENV = 'production';
    delete process.env.MASTRA_DEV;
    delete process.env.MASTRA_EE_LICENSE;
    process.env.MASTRA_LICENSE_KEY = 'LIC-pending';
    clearLicenseCache();
    let resolveValidation!: (response: Response) => void;
    const validation = new Promise<Response>(resolve => {
      resolveValidation = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => validation),
    );

    try {
      expect(isLicenseValid()).toBe(true);
      const agentAuth = new AgentIdentityAuth({
        audience: 'test',
        identity: new FakeIdentity() as unknown as AgentIdentity,
      });
      expect(await agentAuth.authenticateToken('agent-token', request)).toMatchObject({ id: 'agent:support' });

      resolveValidation(
        new Response(JSON.stringify({ valid: false, code: 'INVALID_KEY', reason: 'rejected' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
      );
      await expect(startLicenseValidation()).resolves.toBe(false);
      expect(isLicenseValid()).toBe(false);
      expect(await agentAuth.authenticateToken('agent-token', request)).toBeNull();
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      clearLicenseCache();
      vi.unstubAllGlobals();
    }
  });

  it('does not accept a caller when the license is rejected while verification is in flight', async () => {
    const previous = {
      NODE_ENV: process.env.NODE_ENV,
      MASTRA_DEV: process.env.MASTRA_DEV,
      MASTRA_LICENSE_KEY: process.env.MASTRA_LICENSE_KEY,
      MASTRA_EE_LICENSE: process.env.MASTRA_EE_LICENSE,
    };
    process.env.NODE_ENV = 'production';
    delete process.env.MASTRA_DEV;
    delete process.env.MASTRA_EE_LICENSE;
    process.env.MASTRA_LICENSE_KEY = 'LIC-pending';
    clearLicenseCache();
    let resolveValidation!: (response: Response) => void;
    const validation = new Promise<Response>(resolve => {
      resolveValidation = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => validation),
    );
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => {
      entered = resolve;
    });
    class SlowIdentity {
      async verifyToken(): Promise<VerifiedAgent> {
        entered();
        await new Promise<void>(resolve => {
          release = resolve;
        });
        return {
          subject: 'agent:support',
          provider: 'memory',
          agentId: 'support',
          scopes: [],
          claims: {},
        };
      }
    }

    try {
      const agentAuth = new AgentIdentityAuth({
        audience: 'test',
        identity: new SlowIdentity() as unknown as AgentIdentity,
      });
      const pending = agentAuth.authenticateToken('agent-token', request);
      await started;
      resolveValidation(
        new Response(JSON.stringify({ valid: false, code: 'INVALID_KEY', reason: 'rejected' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
      );
      await expect(startLicenseValidation()).resolves.toBe(false);
      release();
      expect(await pending).toBeNull();
      expect(agentAuth.authorizeUser({ id: 'agent:support', kind: 'agent' })).toBe(false);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      clearLicenseCache();
      vi.unstubAllGlobals();
    }
  });
});
