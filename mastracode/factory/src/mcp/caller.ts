import type { MastraAuthStudio } from '@mastra/auth-studio';
import type { MastraAuthWorkos } from '@mastra/auth-workos';
import { factoryAccess } from '../access.js';
import type { McpCaller } from './token.js';

type WorkOS = ReturnType<MastraAuthWorkos['getWorkOS']>;

/**
 * Looks up the person a verified token names, acting in the org it was granted
 * for. `null` when they no longer belong to that org (or no longer exist);
 * throws when the lookup itself fails.
 */
export type McpCallerResolver = (caller: { userId: string; orgId: string }) => Promise<McpCaller | null>;

type UserManagement = Pick<WorkOS['userManagement'], 'getUser' | 'listOrganizationMemberships'>;

/**
 * Resolves MCP callers against WorkOS on every request, so removing someone
 * from an org ends their MCP access at once rather than when the token expires,
 * and audit entries carry their name.
 */
export function createWorkosMcpCallerResolver(
  userManagement: UserManagement,
  options: {
    /** The org the deployment is pinned to, if any. Tokens for any other org are refused. */
    pinnedOrganizationId?: string;
    /** `roles` with any the sign-in adds, such as ownership of the user's personal org, as signed-in requests get them. */
    withOwnership?: (userId: string, orgId: string, roles: string[]) => Promise<string[]>;
  } = {},
): McpCallerResolver {
  return async ({ userId, orgId }) => {
    if (options.pinnedOrganizationId && orgId !== options.pinnedOrganizationId) return null;
    // Settle both so an outage in either is reported, whichever answers first.
    const [userResult, membershipsResult] = await Promise.allSettled([
      userManagement.getUser(userId),
      userManagement.listOrganizationMemberships({ userId, organizationId: orgId, statuses: ['active'] }),
    ]);
    if (membershipsResult.status === 'rejected') throw membershipsResult.reason;
    if (userResult.status === 'rejected') {
      if (isNotFound(userResult.reason)) return null;
      throw userResult.reason;
    }
    const user = userResult.value;
    const membership = membershipsResult.value.data.find(membership => membership.organizationId === orgId);
    if (!membership) return null;
    const memberRoles = (
      membership.roles?.length ? membership.roles.map(role => role.slug) : [membership.role?.slug]
    ).filter((slug): slug is string => typeof slug === 'string');
    const roles = options.withOwnership ? await options.withOwnership(user.id, orgId, memberRoles) : memberRoles;
    const name = [user.firstName, user.lastName].filter(Boolean).join(' ');
    return {
      userId: user.id,
      orgId,
      profile: {
        ...(name ? { name } : {}),
        ...(user.email ? { email: user.email } : {}),
        ...(user.profilePictureUrl ? { avatarUrl: user.profilePictureUrl } : {}),
      },
      access: factoryAccess({ roles, rolesReported: true }),
    };
  };
}

type PlatformMemberDirectory = Pick<MastraAuthStudio, 'canListMembers' | 'getCurrentMember' | 'pinnedOrganizationId'>;

/**
 * Resolves MCP callers against the Platform org's member list, so they act
 * with the role they have when signed in to the UI: AuthKit's OAuth tokens
 * name the org but not the caller's role in it. The list is at most a minute
 * old, so a demotion or removal counts within a minute; throws when it can't
 * be fetched. It covers the org the deployment is pinned to, so a token for
 * any other org gets no access, and so does everyone when the deployment has
 * no Platform credential to list members with.
 */
export function createPlatformMcpCallerResolver(directory: PlatformMemberDirectory): McpCallerResolver {
  return async ({ userId, orgId }) => {
    if (orgId !== directory.pinnedOrganizationId || !directory.canListMembers) return { userId, orgId, access: null };
    const user = await directory.getCurrentMember(userId);
    if (!user) return null;
    return {
      userId: user.id,
      orgId,
      profile: {
        ...(user.name ? { name: user.name } : {}),
        ...(user.email ? { email: user.email } : {}),
        ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}),
      },
      access: factoryAccess({ roles: user.role ? [user.role] : [], rolesReported: true }),
    };
  };
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 404;
}
