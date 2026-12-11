/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import type { AgentIdentity } from '../identity/agent-identity';
import type { CredentialSource } from './types';

/**
 * Attaches the session agent's own identity token, so calls to other agents
 * and agent-aware APIs authenticate as the agent. Grant params: `audience`, `scopes`.
 */
export function agentIdentitySource(identity: AgentIdentity, { id = 'agent-identity' } = {}): CredentialSource {
  return {
    id,
    async resolve({ grant, session }) {
      if (!session.agent) throw new Error('Session has no agent');
      const { audience, scopes } = grant.credential.type === 'source' ? grant.credential.params : {};
      const token = await identity.getToken({
        agentId: session.agent.id,
        organizationId: session.orgId,
        audience: typeof audience === 'string' ? audience : undefined,
        scopes: Array.isArray(scopes) ? scopes.map(String) : undefined,
        onBehalfOf: session.user ? { id: session.user.id } : undefined,
      });
      return { headers: { authorization: `${token.tokenType} ${token.token}` }, expiresAt: token.expiresAt };
    },
  };
}
