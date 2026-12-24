import type { Mastra } from '../mastra';
import { MASTRA_NORMALIZED_USER_KEY } from '../request-context';
import type { RequestContext } from '../request-context';

/** Written by the auth middleware of `@mastra/server`, next to the unprefixed `user`. */
const MASTRA_USER_KEY = 'mastra__user';
/** Written by `@mastra/server`: `studio` for a request that Studio's own auth signed in. */
const MASTRA_AUTH_MODE_KEY = 'mastra__authMode';

/** Names a signed-in user without storing them, so that a later turn runs with the access they have by then. */
export interface QueuedUser {
  id: string;
  /** The organization they were signed in to, for a user who has several. */
  organizationId?: string;
  /** Signed in to Studio, which can have an auth provider of its own. */
  studio?: true;
  /** Which provider of a `CompositeAuth` signed them in. Another one can know someone else by the same id. */
  provider?: number;
}

interface LookedUpUser {
  id?: unknown;
  organizationId?: string;
  memberships?: Array<{ organizationId?: string }>;
}

interface AuthProvider {
  getUser?: (userId: string) => Promise<LookedUpUser | null>;
  toMastraUser?: (user: unknown) => unknown;
  /** Only on a `CompositeAuth`. */
  getProviders?: () => readonly AuthProvider[];
  getAuthenticatedProvider?: (user: unknown) => AuthProvider | undefined;
}

function authOf(mastra: Mastra | undefined, studio: boolean): AuthProvider | undefined {
  const auth = (studio ? mastra?.getStudio?.()?.auth : undefined) ?? mastra?.getServer?.()?.auth;
  return auth as AuthProvider | undefined;
}

/** Whether the auth middleware signed someone in. An app can keep anything else under `user`, which is saved as it is. */
export function hasSignedInUser(requestContext: RequestContext | undefined): boolean {
  return requestContext?.getRaw(MASTRA_USER_KEY) !== undefined;
}

export function queuedUserOf(
  mastra: Mastra | undefined,
  requestContext: RequestContext | undefined,
): QueuedUser | undefined {
  const user = requestContext?.getRaw(MASTRA_USER_KEY) as LookedUpUser | undefined;
  if (typeof user?.id !== 'string' || !user.id) return undefined;

  const studio = requestContext?.getRaw(MASTRA_AUTH_MODE_KEY) === 'studio';
  const auth = authOf(mastra, studio);
  const signedInBy = auth?.getAuthenticatedProvider?.(user);
  const provider = signedInBy ? auth?.getProviders?.().indexOf(signedInBy) : undefined;
  return {
    id: user.id,
    ...(typeof user.organizationId === 'string' ? { organizationId: user.organizationId } : {}),
    ...(studio ? { studio } : {}),
    ...(provider !== undefined && provider >= 0 ? { provider } : {}),
  };
}

/** The provider that signed the user in. `undefined` when that isn't known, since another one may return someone else. */
function providerOf(mastra: Mastra | undefined, queued: QueuedUser): AuthProvider | undefined {
  const auth = authOf(mastra, queued.studio === true);
  const providers = auth?.getProviders?.();
  if (!providers) return auth;
  return queued.provider === undefined ? undefined : providers[queued.provider];
}

/** The user as the auth provider knows them now. `undefined` when it can't tell or they left the organization. */
export async function lookUpQueuedUser(mastra: Mastra | undefined, queued: QueuedUser): Promise<object | undefined> {
  const provider = providerOf(mastra, queued);
  if (typeof provider?.getUser !== 'function') return undefined;

  const user = await provider.getUser(queued.id);
  if (user?.id !== queued.id) return undefined;

  const { organizationId } = queued;
  if (!organizationId) return user;
  // Only the one they were signed in to: an access check may go by the first membership it finds.
  const memberships = user.memberships?.filter(membership => membership.organizationId === organizationId);
  if (memberships?.length) return { ...user, organizationId, memberships };
  return user.organizationId === organizationId ? user : undefined;
}

/** Signs the sender in again on a server that never saw their request. Their token is gone, so nothing can use it. */
export async function restoreQueuedUser(
  mastra: Mastra | undefined,
  queued: QueuedUser,
  requestContext: RequestContext,
): Promise<void> {
  const user = await lookUpQueuedUser(mastra, queued);
  if (!user) return;

  requestContext.setRaw(MASTRA_USER_KEY, user);
  requestContext.setRaw('user', user);
  const normalized = providerOf(mastra, queued)?.toMastraUser?.(user);
  if (normalized) requestContext.setRaw(MASTRA_NORMALIZED_USER_KEY, normalized);
}
