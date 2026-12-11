/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import type { MastraAuthProviderOptions } from '../provider';
import { MastraAuthProvider } from '../provider';
import type { MastraAuthRequest } from '../types';
import type { AgentIdentity } from './agent-identity';
import type { VerifiedAgent } from './types';

/** The authenticated caller when another agent calls this server with an agent token. */
export interface AgentCaller extends VerifiedAgent {
  id: string;
  kind: 'agent';
}

export interface AgentIdentityAuthOptions extends MastraAuthProviderOptions<AgentCaller> {
  /** Identity provider that verifies inbound agent tokens. */
  identity: AgentIdentity;
  /** Audience inbound tokens must be issued for. Defaults to the provider's own default. */
  audience?: string;
  /** Scopes every inbound agent token must carry. */
  requiredScopes?: string[];
}

/**
 * Server auth provider that accepts agent tokens issued by an {@link AgentIdentity}.
 * Combine with a user auth provider through `CompositeAuth` to accept both.
 *
 * @example
 * ```typescript
 * const identity = new WorkOSAgentIdentity({ organizationId: 'org_123' });
 * new Mastra({
 *   identity,
 *   server: { auth: new CompositeAuth([userAuth, new AgentIdentityAuth({ identity })]) },
 * });
 * ```
 */
export class AgentIdentityAuth extends MastraAuthProvider<AgentCaller> {
  private identity: AgentIdentity;
  private audience?: string;
  private requiredScopes?: string[];

  constructor(options: AgentIdentityAuthOptions) {
    super({ name: 'AgentIdentityAuth', ...options });
    this.identity = options.identity;
    this.audience = options.audience;
    this.requiredScopes = options.requiredScopes;
  }

  async authenticateToken(token: string, _request: MastraAuthRequest): Promise<AgentCaller | null> {
    if (!token) return null;
    let verified: VerifiedAgent | null;
    try {
      verified = await this.identity.verifyToken(token, {
        audience: this.audience,
        requiredScopes: this.requiredScopes,
      });
    } catch {
      return null;
    }
    return verified ? { ...verified, id: verified.subject, kind: 'agent' } : null;
  }

  authorizeUser(): boolean {
    return true;
  }
}
