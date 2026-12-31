/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import { MastraBase } from '@internal/core/base';
import { RegisteredLogger } from '@internal/core/logger';
import { assertAgentIdentityLicensed } from '../ee/license';
import type {
  AgentIdentityRecord,
  AgentToken,
  AgentTokenRequest,
  AgentTokenVerifyOptions,
  VerifiedAgent,
} from './types';

/**
 * Base class for agent identity providers (WorkOS, AgentMail, ...).
 *
 * Gives each Mastra agent a stable, verifiable identity so it can:
 * - authenticate outbound calls with short-lived tokens (`getToken`)
 * - be recognised when calling other services (`verifyToken`)
 */
export abstract class AgentIdentity extends MastraBase {
  /** Short provider key, e.g. 'workos'. */
  abstract readonly provider: string;

  constructor({ name }: { name?: string } = {}) {
    assertAgentIdentityLicensed();
    super({ component: RegisteredLogger.AUTH, name: name ?? 'AgentIdentity' });
  }

  /**
   * Create or fetch the provider identity for an agent.
   * Idempotent in one process. Across processes, idempotent only when the provider rejects a
   * duplicate identity, or the caller passes an id created ahead of time. A replicated deployment
   * that creates identities on first use can register two identities for one agent.
   */
  abstract register(agent: { id: string; name?: string; description?: string }): Promise<AgentIdentityRecord>;

  /** Look up an existing identity. Returns null when the agent is not registered. */
  abstract getIdentity(options: { agentId: string }): Promise<AgentIdentityRecord | null>;

  /** Issue a short-lived access token for the agent. */
  abstract getToken(request: AgentTokenRequest): Promise<AgentToken>;

  /** Verify an inbound agent token. Returns null when the token is invalid. */
  abstract verifyToken(options: AgentTokenVerifyOptions): Promise<VerifiedAgent | null>;

  /**
   * Revoke an agent. The guarantees are provider-specific.
   * The identity record may be kept, and an access token already issued may stay valid until it expires.
   * Cache and in-flight coordination are process-local. A provider may also scan sessions shared by
   * blueprint id and end another process's active sessions returned by that scan. The scan misses
   * sessions created after it.
   */
  revoke?(options: { agentId: string }): Promise<void>;
}
