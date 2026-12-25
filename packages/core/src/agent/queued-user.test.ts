import { describe, expect, it } from 'vitest';
import type { Mastra } from '../mastra';
import { RequestContext } from '../request-context';
import { CompositeAuth, MastraAuthProvider } from '../server';
import { lookUpQueuedUser, queuedUserOf } from './queued-user';

type User = { id: string; name: string };

/** Knows its users by token and by id, as a real provider does. */
class Directory extends MastraAuthProvider<User> {
  constructor(private readonly users: Record<string, User>) {
    super({ name: 'directory' });
  }

  async authenticateToken(token: string) {
    return this.users[token] ?? null;
  }

  async authorizeUser() {
    return true;
  }

  async getCurrentUser() {
    return null;
  }

  async getUser(id: string) {
    // A new object, as from a request to the provider.
    const user = Object.values(this.users).find(candidate => candidate.id === id);
    return user ? { ...user } : null;
  }
}

const signedIn = (user: User, authMode = 'server') =>
  new RequestContext<unknown>([
    ['mastra__user', user],
    ['mastra__authMode', authMode],
  ]);

const mastraWith = (server: unknown, studio?: unknown) =>
  ({
    getServer: () => ({ auth: server }),
    getStudio: () => (studio ? { auth: studio } : undefined),
  }) as unknown as Mastra;

// Two providers can use the same id for different people. Looked up in the wrong one, a queued message would run with
// someone else's access. (#32782)
describe('looking up who queued a message', () => {
  const staff = new Directory({ 'staff-token': { id: '1', name: 'Ann from staff' } });
  const customers = new Directory({ 'customer-token': { id: '1', name: 'Bob the customer' } });

  it('asks the provider of a composite that signed them in', async () => {
    const auth = new CompositeAuth([staff, customers]);
    const mastra = mastraWith(auth);
    const user = (await auth.authenticateToken('customer-token', {} as never)) as User;

    const queued = queuedUserOf(mastra, signedIn(user))!;
    expect(await lookUpQueuedUser(mastra, JSON.parse(JSON.stringify(queued)))).toMatchObject({
      name: 'Bob the customer',
    });
  });

  it('finds nobody when it is unknown which provider of a composite signed them in', async () => {
    const mastra = mastraWith(new CompositeAuth([staff, customers]));
    const queued = queuedUserOf(mastra, signedIn({ id: '1', name: 'Bob the customer' }))!;
    expect(await lookUpQueuedUser(mastra, queued)).toBeUndefined();
  });

  it.each([
    ['names it on the user', { organizationMembershipId: 'in-acme' }, true],
    ['lists it', { memberships: [{ id: 'in-globex' }, { id: 'in-acme' }] }, true],
    ['only knows another one', { organizationMembershipId: 'in-globex', memberships: [{ id: 'in-globex' }] }, false],
  ])('restores the membership of the login when the provider %s: %#', async (_how, known, isFound) => {
    const mastra = mastraWith({ getUser: async (id: string) => ({ id, ...known }) });
    const context = new RequestContext<unknown>([['mastra__user', { id: '1', organizationMembershipId: 'in-acme' }]]);
    const user = await lookUpQueuedUser(mastra, queuedUserOf(mastra, context)!);
    expect(user).toEqual(isFound ? { id: '1', ...known, organizationMembershipId: 'in-acme' } : undefined);
  });

  it("asks Studio's provider for a Studio user", async () => {
    const mastra = mastraWith(customers, staff);
    const queued = queuedUserOf(mastra, signedIn({ id: '1', name: 'Ann from staff' }, 'studio'))!;
    expect(await lookUpQueuedUser(mastra, queued)).toMatchObject({ name: 'Ann from staff' });
  });
});
