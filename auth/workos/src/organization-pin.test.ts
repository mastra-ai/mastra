import { verifyJwks } from '@mastra/auth';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { workosSdkMock } from './_types/workos-sdk-mock';
import type { MastraAuthWorkosOptions } from './types';
import { MastraAuthWorkos } from './index';

vi.mock('@workos-inc/node');
vi.mock('@mastra/auth', () => ({ verifyJwks: vi.fn() }));

const { listOrganizationMemberships, getUser } = workosSdkMock.userManagement;
const { createOrganization } = workosSdkMock.organizations;

const PINNED = 'org_customer';
const OTHER = 'org_other';

const workosUser = {
  id: 'user_1',
  email: 'ada@example.com',
  firstName: 'Ada',
  lastName: 'Lovelace',
  profilePictureUrl: null,
  emailVerified: true,
  createdAt: '2026-01-01T00:00:00.000Z',
};

function membership(organizationId: string, status = 'active') {
  return { id: `om_${organizationId}`, organizationId, status, userId: 'user_1', role: { slug: 'member' } };
}

function memberOf(...memberships: ReturnType<typeof membership>[]) {
  listOrganizationMemberships.mockResolvedValue({
    data: memberships,
    autoPagination: async () => memberships,
  });
}

function createAuth(options: MastraAuthWorkosOptions = {}, sessionOrganizationId?: string) {
  const auth = new MastraAuthWorkos({
    apiKey: 'sk_test',
    clientId: 'client_test',
    redirectUri: 'https://example.com/auth/callback',
    session: { cookiePassword: 'test-cookie-password-at-least-32-chars' },
    ...options,
  });
  const withAuth = vi.fn(async (request: Request) => ({
    auth: request.headers.get('cookie')
      ? { user: workosUser, organizationId: sessionOrganizationId, accessToken: 'token' }
      : { user: null },
  }));
  (auth as unknown as { authService: { withAuth: typeof withAuth } }).authService = { withAuth };
  return auth;
}

const cookieRequest = () => new Request('https://example.com/api', { headers: { cookie: 'wos_session=sealed' } });
const bearerRequest = () => new Request('https://example.com/api');

/** Each way a person can reach the server, run against the same rules. */
const signIns = [
  ['session cookie', (auth: MastraAuthWorkos) => auth.authenticateToken('', cookieRequest() as never)],
  ['bearer token', (auth: MastraAuthWorkos) => auth.authenticateToken('jwt', bearerRequest() as never)],
  ['current user lookup', (auth: MastraAuthWorkos) => auth.getCurrentUser(cookieRequest())],
] as const;

describe('MastraAuthWorkos organization pin', () => {
  beforeEach(() => {
    vi.stubEnv('WORKOS_ORGANIZATION_ID', undefined);
    listOrganizationMemberships.mockReset();
    createOrganization.mockReset();
    getUser.mockReset();
    getUser.mockResolvedValue(workosUser);
    vi.mocked(verifyJwks).mockReset();
    vi.mocked(verifyJwks).mockResolvedValue({ sub: 'user_1' });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe.each(signIns)('%s', (_name, signIn) => {
    it('serves a member in the pinned organization, whichever one their session is on', async () => {
      memberOf(membership(OTHER), membership(PINNED));
      const auth = createAuth({ organizationId: PINNED }, OTHER);

      const user = await signIn(auth);

      expect(user).toMatchObject({
        id: 'user_1',
        organizationId: PINNED,
        organizationMembershipId: `om_${PINNED}`,
        memberships: [{ organizationId: PINNED }],
      });
      expect(await auth.authorizeUser(user as never)).toBe(true);
    });

    it('rejects a user who belongs only to another organization', async () => {
      memberOf(membership(OTHER));
      expect(await signIn(createAuth({ organizationId: PINNED }, OTHER))).toBeNull();
    });

    it.each(['inactive', 'pending'])('rejects a user whose membership is %s', async status => {
      memberOf(membership(PINNED, status));
      expect(await signIn(createAuth({ organizationId: PINNED }, PINNED))).toBeNull();
    });

    it('rejects the user when memberships cannot be read', async () => {
      listOrganizationMemberships.mockRejectedValue(new Error('WorkOS is down'));
      expect(await signIn(createAuth({ organizationId: PINNED }, PINNED))).toBeNull();
    });

    it('reads the pin from WORKOS_ORGANIZATION_ID', async () => {
      vi.stubEnv('WORKOS_ORGANIZATION_ID', PINNED);
      memberOf(membership(OTHER));
      expect(await signIn(createAuth())).toBeNull();
    });

    it('serves any user without looking up memberships when no pin is set', async () => {
      const auth = createAuth();
      const user = await signIn(auth);

      expect(user).toMatchObject({ id: 'user_1' });
      expect(await auth.authorizeUser(user as never)).toBe(true);
      expect(listOrganizationMemberships).not.toHaveBeenCalled();
    });
  });

  it('still rejects non-members when authorizeUser is overridden', async () => {
    memberOf(membership(OTHER));
    const auth = createAuth({ organizationId: PINNED, authorizeUser: () => true });
    expect(await auth.authenticateToken('', cookieRequest() as never)).toBeNull();
  });

  it('does not authorize a user resolved for another organization', async () => {
    const auth = createAuth({ organizationId: PINNED });
    expect(await auth.authorizeUser({ id: 'user_1', workosId: 'user_1', organizationId: OTHER })).toBe(false);
  });

  it('looks memberships up once for repeated requests', async () => {
    memberOf(membership(PINNED));
    const auth = createAuth({ organizationId: PINNED });
    await auth.authenticateToken('', cookieRequest() as never);
    await auth.authenticateToken('', cookieRequest() as never);
    expect(listOrganizationMemberships).toHaveBeenCalledTimes(1);
  });

  it('ignores an organization claim on a bearer token unless claims are trusted', async () => {
    memberOf(membership(OTHER));
    vi.mocked(verifyJwks).mockResolvedValue({ sub: 'user_1', org_id: PINNED });
    const auth = createAuth({ organizationId: PINNED });
    expect(await auth.authenticateToken('jwt', bearerRequest() as never)).toBeNull();
  });

  it.each([
    [PINNED, true],
    [OTHER, false],
    [undefined, false],
  ])('trusted service token for organization %s is accepted: %s', async (org_id, accepted) => {
    listOrganizationMemberships.mockRejectedValue(new Error('not a user'));
    vi.mocked(verifyJwks).mockResolvedValue({ sub: 'service_1', org_id });
    const auth = createAuth({ organizationId: PINNED, trustJwtClaims: true });

    const user = await auth.authenticateToken('jwt', bearerRequest() as never);

    expect(user?.organizationId).toBe(accepted ? PINNED : undefined);
    expect(user !== null).toBe(accepted);
  });

  it('never creates or picks another organization for a pinned deployment', async () => {
    const auth = createAuth({ organizationId: PINNED });
    memberOf(membership(OTHER));
    expect(await auth.ensureOrganization('user_1')).toBeUndefined();
    memberOf();
    expect(await auth.ensureOrganization('user_1')).toBeUndefined();
    memberOf(membership(OTHER), membership(PINNED));
    expect(await auth.ensureOrganization('user_1')).toBe(PINNED);
    expect(createOrganization).not.toHaveBeenCalled();
  });
});
