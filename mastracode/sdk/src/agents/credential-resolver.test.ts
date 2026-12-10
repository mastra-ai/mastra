import { RequestContext } from '@mastra/core/request-context';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthCredential, CredentialStore } from '../auth/types.js';
import {
  hasCredentialStoreProvider,
  prepareCredentialTenant,
  withCredentialTenantPreparation,
  resolveCredentialStore,
  resolveTenantFromRequestContext,
  setCredentialLogger,
  setCredentialStoreProvider,
} from './credential-resolver.js';
import { MastraCodeGateway } from './mastracode-gateway.js';

function fakeStore(data: Record<string, AuthCredential>): CredentialStore {
  return {
    reload: () => {},
    get: provider => data[provider],
    getStoredApiKey: provider => {
      const cred = data[provider];
      return cred?.type === 'api_key' ? cred.key : undefined;
    },
    getApiKey: async provider => {
      const cred = data[provider];
      if (!cred) return undefined;
      return cred.type === 'api_key' ? cred.key : cred.access;
    },
  };
}

afterEach(() => {
  setCredentialStoreProvider(undefined);
});

describe('credential store provider registry', () => {
  it('reports no provider by default', () => {
    expect(hasCredentialStoreProvider()).toBe(false);
    expect(resolveCredentialStore(new RequestContext())).toBeUndefined();
  });

  it('resolves the tenant store when a provider and authenticated user exist', () => {
    const store = fakeStore({});
    let seenTenant: unknown;
    setCredentialStoreProvider(tenant => {
      seenTenant = tenant;
      return store;
    });
    expect(hasCredentialStoreProvider()).toBe(true);

    const ctx = new RequestContext();
    ctx.set('user', { workosId: 'user_1', id: 'prov_1', organizationId: 'org_1' });

    expect(resolveCredentialStore(ctx)).toBe(store);
    expect(seenTenant).toEqual({ orgId: 'org_1', userId: 'user_1', credentialScope: 'user' });
  });

  it('fails closed without an authenticated tenant on the request context', async () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    setCredentialStoreProvider(() => fakeStore({}));
    const withoutContext = resolveCredentialStore(undefined);
    const emptyContext = resolveCredentialStore(new RequestContext());

    expect(withoutContext).toMatchObject({ allowEnvironmentFallback: false });
    expect(emptyContext).toBe(withoutContext);
    await expect(withoutContext?.getApiKey('anthropic')).resolves.toBeUndefined();
    expect(warn).toHaveBeenNthCalledWith(1, '[MastraCode] Tenant credential resolution failed closed', {
      reason: 'missing-user-context',
      hasRequestContext: false,
    });
    expect(warn).toHaveBeenNthCalledWith(2, '[MastraCode] Tenant credential resolution failed closed', {
      reason: 'missing-user-context',
      hasRequestContext: true,
    });
    warn.mockRestore();
  });

  it('logs failures through a registered logger', () => {
    const error = vi.fn();
    setCredentialLogger({ error });
    try {
      setCredentialStoreProvider(() => fakeStore({}));
      resolveCredentialStore(new RequestContext());
      expect(error).toHaveBeenCalledWith('[MastraCode] Tenant credential resolution failed closed', {
        reason: 'missing-user-context',
        hasRequestContext: true,
      });
    } finally {
      setCredentialLogger(undefined);
    }
  });

  it('fails closed when the tenant store provider cannot resolve a store', async () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    setCredentialStoreProvider(() => undefined);
    const ctx = new RequestContext();
    ctx.set('user', { workosId: 'user_1', organizationId: 'org_1' });

    const store = resolveCredentialStore(ctx);
    expect(store).toMatchObject({ allowEnvironmentFallback: false });
    await expect(store?.getApiKey('anthropic')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('[MastraCode] Tenant credential resolution failed closed', {
      reason: 'credential-store-unavailable',
      hasOrganization: true,
      credentialScope: 'user',
      ownerResolved: true,
    });
    warn.mockRestore();
  });

  it('falls back to the provider id when workosId is absent', () => {
    const ctx = new RequestContext();
    ctx.set('user', { id: 'prov_2' });
    expect(resolveTenantFromRequestContext(ctx)).toEqual({
      orgId: undefined,
      userId: 'prov_2',
      credentialScope: 'user',
    });
  });

  it('reads a session-shaped user, whose org lives on the session half', () => {
    const ctx = new RequestContext();
    ctx.set('user', { session: { activeOrganizationId: 'org_1' }, user: { id: 'prov_3' } });
    expect(resolveTenantFromRequestContext(ctx)).toEqual({
      orgId: 'org_1',
      userId: 'prov_3',
      credentialScope: 'user',
    });
  });

  it('takes a session-shaped user org from the session half only, never the inner user', () => {
    const ctx = new RequestContext();
    ctx.set('user', { session: {}, user: { id: 'prov_4', organizationId: 'org_9' } });
    // `toFactoryAuthUser` in `@mastra/factory` reads the session half and nothing
    // else. Falling back to the inner user here would resolve a tenant the
    // Factory refuses, and the two would disagree about who the caller is.
    expect(resolveTenantFromRequestContext(ctx)).toEqual({
      orgId: undefined,
      userId: 'prov_4',
      credentialScope: 'user',
    });
  });

  it.each(['factory', 'user'] as const)('ignores client-writable %s scope and identity', credentialScope => {
    const ctx = new RequestContext();
    ctx.set('user', { workosId: 'user_1', organizationId: 'org_1' });
    ctx.set('controller', {
      state: {
        factoryProjectId: 'project-1',
        factoryModelScope: credentialScope,
        factoryOwnerUserId: 'victim',
        factoryOrgId: 'foreign-org',
      },
    });
    expect(resolveTenantFromRequestContext(ctx)).toEqual({
      orgId: 'org_1',
      userId: 'user_1',
      credentialScope: 'user',
    });
  });

  it('accepts only host-resolved policy and passes it to cloned subagent contexts', async () => {
    const tenant = { orgId: 'org_1', userId: 'owner', credentialScope: 'user' as const };
    setCredentialStoreProvider(
      () => fakeStore({}),
      async () => tenant,
    );
    const ctx = new RequestContext();
    ctx.set('user', { workosId: 'sender', organizationId: 'org_1' });
    ctx.set('mastracode__credentialPolicy', tenant);
    expect(resolveTenantFromRequestContext(ctx)).toBeUndefined();
    await prepareCredentialTenant(ctx);
    expect(resolveTenantFromRequestContext(ctx)).toEqual(tenant);
    const clone = new RequestContext(ctx.entries());
    expect(resolveTenantFromRequestContext(clone)).toEqual(tenant);
    const roundTripped = new RequestContext(JSON.parse(JSON.stringify([...ctx.entries()])));
    expect(resolveTenantFromRequestContext(roundTripped)).toBeUndefined();
  });

  it('binds a primed principal context to its session and preserves that origin in forked contexts', async () => {
    const resolve = vi.fn(async () => ({ orgId: 'org_1', userId: 'owner', credentialScope: 'factory' as const }));
    setCredentialStoreProvider(() => undefined, resolve);
    const principal = new RequestContext();
    principal.set('user', { id: 'user_1', organizationId: 'org_1' });
    await prepareCredentialTenant(principal);
    const session = new RequestContext(principal.entries());
    session.set('controller', { resourceId: 'session-1', threadId: 'thread-1' });
    await prepareCredentialTenant(session);
    expect(resolve).toHaveBeenLastCalledWith(session);
    const fork = new RequestContext(session.entries());
    fork.set('controller', { resourceId: 'session-1', threadId: 'fork-thread' });
    await prepareCredentialTenant(fork);
    expect(resolve).toHaveBeenLastCalledWith(session);
    expect(resolveTenantFromRequestContext(fork)).toEqual({
      orgId: 'org_1',
      userId: 'owner',
      credentialScope: 'factory',
    });
  });

  // A host that declared no policy inputs gets its resolver called on every preparation, even of the
  // same context object.
  it('refreshes policy for each invocation and invalidates it when lookup fails', async () => {
    const factory = { orgId: 'org_1', userId: 'owner', credentialScope: 'factory' as const };
    const user = { ...factory, credentialScope: 'user' as const };
    const resolver = vi
      .fn()
      .mockResolvedValueOnce(factory)
      .mockResolvedValueOnce(user)
      .mockRejectedValueOnce(new Error('database unavailable'));
    setCredentialStoreProvider(() => fakeStore({}), resolver);
    const ctx = new RequestContext();
    const resolve = vi.fn(({ requestContext }) => resolveTenantFromRequestContext(requestContext));
    const model = withCredentialTenantPreparation(resolve);
    await expect(model({ requestContext: ctx })).resolves.toEqual(factory);
    await expect(model({ requestContext: ctx })).resolves.toEqual(user);
    await expect(model({ requestContext: ctx })).rejects.toThrow('database unavailable');
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resolveTenantFromRequestContext(ctx)).toBeUndefined();
  });

  // The same, on a context with a principal and a session, where a host that opted in would reuse.
  it('calls a resolver registered without policy inputs on every preparation of the same context', async () => {
    const tenant = { orgId: 'org_1', userId: 'owner', credentialScope: 'factory' as const };
    const resolver = vi.fn(async (_context: RequestContext) => tenant);
    setCredentialStoreProvider(() => fakeStore({}), resolver);
    const ctx = new RequestContext();
    ctx.set('user', { workosId: 'user_1', organizationId: 'org_1' });
    ctx.set('controller', { sessionId: 'session-1', resourceId: 'session-1', threadId: 'thread-1' });

    await prepareCredentialTenant(ctx);
    await prepareCredentialTenant(ctx);
    await prepareCredentialTenant(ctx);

    expect(resolver).toHaveBeenCalledTimes(3);
  });

  describe('a second preparation of the same context object, for a host that declared its policy inputs', () => {
    const tenant = { orgId: 'org_1', userId: 'owner', credentialScope: 'factory' as const };

    afterEach(() => {
      vi.useRealTimers();
    });

    /** A host whose policy also depends on a `plan` value it keeps in the context. */
    function preparedSession() {
      const resolver = vi.fn(async (_context: RequestContext) => tenant);
      setCredentialStoreProvider(() => fakeStore({}), resolver, { policyInputs: context => [context.get('plan')] });
      const ctx = new RequestContext();
      ctx.set('user', { workosId: 'user_1', organizationId: 'org_1' });
      ctx.set('controller', { sessionId: 'session-1', resourceId: 'session-1', threadId: 'thread-1' });
      ctx.set('plan', 'team');
      return { resolver, ctx };
    }

    it('looks the policy up again the moment a declared input changes', async () => {
      const { resolver, ctx } = preparedSession();
      await prepareCredentialTenant(ctx);
      await prepareCredentialTenant(ctx);
      expect(resolver).toHaveBeenCalledTimes(1);

      ctx.set('plan', 'enterprise');
      await prepareCredentialTenant(ctx);
      expect(resolver).toHaveBeenCalledTimes(2);
      await prepareCredentialTenant(ctx);
      expect(resolver).toHaveBeenCalledTimes(2);
    });

    // The declared inputs are read from the context the resolver gets: for a derived context, its parent.
    it("looks a derived context's policy up again after a declared input changed on its parent", async () => {
      const { resolver, ctx: parent } = preparedSession();
      await prepareCredentialTenant(parent);
      const child = new RequestContext(parent.entries());
      child.set('controller', { resourceId: '', threadId: null });
      await prepareCredentialTenant(child);
      await prepareCredentialTenant(child);
      expect(resolver).toHaveBeenCalledTimes(2);

      parent.set('plan', 'enterprise');
      await prepareCredentialTenant(child);

      expect(resolver).toHaveBeenCalledTimes(3);
      expect(resolver).toHaveBeenLastCalledWith(parent);
    });

    // A list that grows is a change even while its first values still match.
    it('looks the policy up again when the declared inputs gain a value', async () => {
      const { resolver, ctx } = preparedSession();
      setCredentialStoreProvider(() => fakeStore({}), resolver, {
        policyInputs: context =>
          context.get('region') === undefined ? [context.get('plan')] : [context.get('plan'), context.get('region')],
      });
      await prepareCredentialTenant(ctx);
      await prepareCredentialTenant(ctx);
      expect(resolver).toHaveBeenCalledTimes(1);

      ctx.set('region', 'eu');
      await prepareCredentialTenant(ctx);

      expect(resolver).toHaveBeenCalledTimes(2);
    });

    // A host's declaration that throws cannot be compared, so it is treated as no declaration.
    it('looks the policy up again when the declared inputs cannot be read', async () => {
      const { resolver, ctx } = preparedSession();
      setCredentialStoreProvider(() => fakeStore({}), resolver, {
        policyInputs: () => {
          throw new Error('broken');
        },
      });
      await prepareCredentialTenant(ctx);
      await prepareCredentialTenant(ctx);
      expect(resolver).toHaveBeenCalledTimes(2);
    });

    // Agent reuses a workspace or memory resolution only while the context is unchanged, and
    // memory resolution prepares credentials first, so a write here made every reuse miss.
    it('reuses the resolved policy without a lookup or a context write', async () => {
      const { resolver, ctx } = preparedSession();
      await prepareCredentialTenant(ctx);
      const entries = [...ctx.entries()];

      await prepareCredentialTenant(ctx);

      expect(resolver).toHaveBeenCalledTimes(1);
      expect([...ctx.entries()]).toEqual(entries);
      expect(resolveTenantFromRequestContext(ctx)).toEqual(tenant);
    });

    it('looks the policy up again on a clone, as every model invocation prepares one', async () => {
      const { resolver, ctx } = preparedSession();
      await prepareCredentialTenant(ctx);

      await prepareCredentialTenant(new RequestContext(ctx.entries()));

      expect(resolver).toHaveBeenCalledTimes(2);
    });

    it('looks the policy up again once the reuse window has passed', async () => {
      vi.useFakeTimers({ toFake: ['Date', 'performance'] });
      const { resolver, ctx } = preparedSession();
      await prepareCredentialTenant(ctx);

      vi.advanceTimersByTime(14_000);
      await prepareCredentialTenant(ctx);
      expect(resolver).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(1_000);
      await prepareCredentialTenant(ctx);
      expect(resolver).toHaveBeenCalledTimes(2);
    });

    // The window is measured on the monotonic clock, so a wall clock set back does not extend it.
    it('looks the policy up again after the window even when the wall clock was set back', async () => {
      vi.useFakeTimers({ toFake: ['Date', 'performance'] });
      const { resolver, ctx } = preparedSession();
      await prepareCredentialTenant(ctx);

      vi.setSystemTime(Date.now() - 3_600_000);
      vi.advanceTimersByTime(15_000);
      await prepareCredentialTenant(ctx);

      expect(resolver).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['user', (ctx: RequestContext) => ctx.set('user', { workosId: 'user_2', organizationId: 'org_1' })],
      [
        "user's organization, changed in place",
        (ctx: RequestContext) => {
          (ctx.get('user') as { organizationId: string }).organizationId = 'org_2';
        },
      ],
      [
        'controller session',
        (ctx: RequestContext) =>
          ctx.set('controller', { sessionId: 'session-2', resourceId: 'session-1', threadId: 'thread-1' }),
      ],
      [
        'session, changed in place',
        (ctx: RequestContext) => {
          (ctx.get('controller') as { sessionId: string }).sessionId = 'session-2';
        },
      ],
      [
        'resource, changed in place',
        (ctx: RequestContext) => {
          (ctx.get('controller') as { resourceId: string }).resourceId = 'resource-2';
        },
      ],
      [
        'thread, changed in place',
        (ctx: RequestContext) => {
          (ctx.get('controller') as { threadId: string }).threadId = 'thread-2';
        },
      ],
    ])('looks the policy up again after the %s changed', async (_change, change) => {
      const { resolver, ctx } = preparedSession();
      await prepareCredentialTenant(ctx);

      change(ctx);
      await prepareCredentialTenant(ctx);

      expect(resolver).toHaveBeenCalledTimes(2);
      expect(resolver).toHaveBeenLastCalledWith(ctx);
    });

    it('does not reuse an older policy while a newer preparation of the context is pending', async () => {
      const { resolver, ctx } = preparedSession();
      const older = deferred<typeof tenant>();
      const newer = deferred<typeof tenant>();
      resolver.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
      const first = prepareCredentialTenant(ctx);
      const second = prepareCredentialTenant(ctx);
      // The older lookup installs its policy while the newer one is still running.
      older.resolve(tenant);
      await first;
      expect(resolveTenantFromRequestContext(ctx)).toEqual(tenant);

      await prepareCredentialTenant(ctx);

      expect(resolver).toHaveBeenCalledTimes(3);
      newer.resolve(tenant);
      await second;
    });

    // A failed lookup installs a policy with no tenant; a later preparation must try again rather
    // than keep the failure for the window.
    it('looks the policy up again after a failed lookup', async () => {
      const { resolver, ctx } = preparedSession();
      resolver.mockRejectedValueOnce(new Error('database unavailable'));
      await expect(prepareCredentialTenant(ctx)).rejects.toThrow('database unavailable');

      await prepareCredentialTenant(ctx);

      expect(resolver).toHaveBeenCalledTimes(2);
      expect(resolveTenantFromRequestContext(ctx)).toEqual(tenant);
    });

    // A derived context (a subagent's, or memory's own) resolves against the parent that holds the
    // session, so the parent's principal is what a reuse must still match.
    it("looks a derived context's policy up again after its parent's principal changed", async () => {
      const { resolver, ctx: parent } = preparedSession();
      await prepareCredentialTenant(parent);
      const child = new RequestContext(parent.entries());
      child.set('controller', { resourceId: '', threadId: null });
      await prepareCredentialTenant(child);
      await prepareCredentialTenant(child);
      expect(resolver).toHaveBeenCalledTimes(2);

      parent.set('user', { workosId: 'user_2', organizationId: 'org_1' });
      await prepareCredentialTenant(child);

      expect(resolver).toHaveBeenCalledTimes(3);
      expect(resolver).toHaveBeenLastCalledWith(parent);
    });

    // When the parent no longer holds a session, the derived context becomes its own source, and a
    // policy resolved against the parent must not stand in for one resolved against it.
    it('looks the policy up again when a derived context stops resolving against its parent', async () => {
      const { resolver, ctx: parent } = preparedSession();
      await prepareCredentialTenant(parent);
      // Shares the parent's user and controller objects.
      const child = new RequestContext(parent.entries());
      await prepareCredentialTenant(child);
      expect(resolver).toHaveBeenLastCalledWith(parent);

      parent.set('controller', { sessionId: 'session-1', threadId: 'thread-1' });
      await prepareCredentialTenant(child);

      expect(resolver).toHaveBeenCalledTimes(3);
      expect(resolver).toHaveBeenLastCalledWith(child);
    });

    // The lookup a reuse skips also refreshes the tenant's cached credentials in Factory, so a reuse
    // lets the store refresh a stale view.
    it('lets the credential store refresh its cached view when it reuses the policy', async () => {
      const { resolver, ctx } = preparedSession();
      const reload = vi.fn();
      setCredentialStoreProvider(() => ({ ...fakeStore({}), reload }), resolver, {
        policyInputs: context => [context.get('plan')],
      });
      await prepareCredentialTenant(ctx);
      reload.mockClear();

      await prepareCredentialTenant(ctx);

      expect(reload).toHaveBeenCalledOnce();
      expect(resolver).toHaveBeenCalledOnce();
    });

    // #32080: a caller whose preparation resolved must read a resolved policy. A reuse that waited
    // for anything would let a preparation started meanwhile replace the policy with its pending
    // token before the caller reads it.
    it('leaves the reusing caller its tenant when another preparation of the context starts right after', async () => {
      const { resolver, ctx } = preparedSession();
      await prepareCredentialTenant(ctx);
      const read = withCredentialTenantPreparation(({ requestContext }) =>
        resolveTenantFromRequestContext(requestContext),
      );
      const lookup = deferred<typeof tenant>();
      resolver.mockReturnValueOnce(lookup.promise);

      const reused = read({ requestContext: ctx });
      // One tick later, with the reuse finished unless it waited, the thread changes and a new
      // preparation starts.
      await Promise.resolve();
      (ctx.get('controller') as { threadId: string }).threadId = 'thread-2';
      const next = prepareCredentialTenant(ctx);

      expect(await reused).toEqual(tenant);
      lookup.resolve(tenant);
      await next;
    });

    // The same with no yield in between: the new preparation starts before the reusing caller's
    // continuation runs.
    it('leaves the reusing caller its tenant when another preparation of the context starts at once', async () => {
      const { resolver, ctx } = preparedSession();
      await prepareCredentialTenant(ctx);
      const read = withCredentialTenantPreparation(({ requestContext }) =>
        resolveTenantFromRequestContext(requestContext),
      );
      const lookup = deferred<typeof tenant>();
      resolver.mockReturnValueOnce(lookup.promise);

      const reused = read({ requestContext: ctx });
      (ctx.get('controller') as { threadId: string }).threadId = 'thread-2';
      const next = prepareCredentialTenant(ctx);

      expect(await reused).toEqual(tenant);
      // Outside the caller's own read, the context holds the newer preparation's pending policy.
      expect(resolveTenantFromRequestContext(ctx)).toBeUndefined();
      lookup.resolve(tenant);
      await next;
    });
  });

  // A full lookup installs its policy, then its caller resumes; a preparation that starts in between
  // must not leave that caller reading its pending token.
  it('leaves a caller whose lookup resolved its tenant when another preparation starts before it resumes', async () => {
    const tenant = { orgId: 'org_1', userId: 'owner', credentialScope: 'factory' as const };
    const first = deferred<typeof tenant>();
    const second = deferred<typeof tenant>();
    const resolver = vi
      .fn(async (_context: RequestContext) => tenant)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    setCredentialStoreProvider(() => fakeStore({}), resolver);
    const ctx = new RequestContext();
    const read = withCredentialTenantPreparation(({ requestContext }) =>
      resolveTenantFromRequestContext(requestContext),
    );

    const reader = read({ requestContext: ctx });
    // Registered after the preparation awaits the lookup, so it runs right after the install.
    let next: Promise<void> | undefined;
    void first.promise.then(() => {
      next = prepareCredentialTenant(ctx);
    });
    first.resolve(tenant);

    expect(await reader).toEqual(tenant);
    second.resolve(tenant);
    await next;
  });

  it('retains the trusted origin during concurrent preparations of a stripped context', async () => {
    const tenant = { orgId: 'org_1', userId: 'owner', credentialScope: 'factory' as const };
    const resolver = vi.fn(async (_context: RequestContext) => tenant);
    setCredentialStoreProvider(() => fakeStore({}), resolver);
    const parent = new RequestContext();
    parent.set('controller', { resourceId: 'session-1', threadId: 'thread-1' });
    await prepareCredentialTenant(parent);
    const child = new RequestContext(parent.entries());
    child.set('controller', { resourceId: '', threadId: null });
    let finishLookup = () => {};
    const pendingLookup = new Promise<typeof tenant>(resolve => {
      finishLookup = () => resolve(tenant);
    });
    resolver.mockReturnValueOnce(pendingLookup);
    const pending = prepareCredentialTenant(child);
    await prepareCredentialTenant(child);
    expect(resolver.mock.calls.slice(1).map(([source]) => source)).toEqual([parent, parent]);
    finishLookup();
    await pending;
    expect(resolveTenantFromRequestContext(child)).toEqual(tenant);
  });

  function deferred<T>() {
    let settle!: { resolve: (value: T) => void; reject: (error: unknown) => void };
    const promise = new Promise<T>((resolve, reject) => {
      settle = { resolve, reject };
    });
    return { promise, ...settle };
  }

  it.each([
    [0, 1],
    [1, 0],
  ])('keeps the newest successful tenant policy when lookups finish %i then %i', async (first, second) => {
    const tenants = [
      { orgId: 'org_1', userId: 'owner_1', credentialScope: 'user' as const },
      { orgId: 'org_2', userId: 'owner_2', credentialScope: 'user' as const },
    ];
    const stores = [
      fakeStore({ openai: { type: 'api_key', key: 'tenant-1-key' } }),
      fakeStore({ openai: { type: 'api_key', key: 'tenant-2-key' } }),
    ];
    type Tenant = (typeof tenants)[number];
    const lookups: Array<ReturnType<typeof deferred<Tenant>>> = [];
    setCredentialStoreProvider(
      tenant =>
        stores[tenants.findIndex(candidate => candidate.orgId === tenant.orgId && candidate.userId === tenant.userId)],
      async () => {
        const lookup = deferred<Tenant>();
        lookups.push(lookup);
        return lookup.promise;
      },
    );
    const readStore = withCredentialTenantPreparation(({ requestContext }) => resolveCredentialStore(requestContext));
    const ctx = new RequestContext();
    const reads = [readStore({ requestContext: ctx }), readStore({ requestContext: ctx })];
    await vi.waitFor(() => expect(lookups).toHaveLength(2));
    let newest = -1;
    for (const index of [first, second]) {
      lookups[index]!.resolve(tenants[index]!);
      newest = Math.max(newest, index);
      await expect(reads[index]).resolves.toBe(stores[newest]);
      expect(resolveTenantFromRequestContext(ctx)).toEqual(tenants[newest]);
      expect(resolveCredentialStore(ctx)).toBe(stores[newest]);
      await expect(resolveCredentialStore(ctx)?.getApiKey('openai')).resolves.toBe(`tenant-${newest + 1}-key`);
    }
    expect(resolveTenantFromRequestContext(ctx)).toEqual(tenants[1]);
    expect(resolveCredentialStore(ctx)).toBe(stores[1]);
  });

  // Guard, not a regression test: it passes on main, which never installs on failure. It stops a fix
  // that installs a failed lookup's outcome unconditionally (the patch proposed in #32061) from
  // letting an older failure revoke a newer success.
  it('keeps a newer successful preparation when an older overlapping one fails afterwards', async () => {
    const tenant = { orgId: 'org_1', userId: 'owner', credentialScope: 'user' as const };
    const store = fakeStore({});
    const lookups: Array<ReturnType<typeof deferred<typeof tenant | undefined>>> = [];
    setCredentialStoreProvider(
      () => store,
      async () => {
        const lookup = deferred<typeof tenant | undefined>();
        lookups.push(lookup);
        return lookup.promise;
      },
    );
    const readStore = withCredentialTenantPreparation(({ requestContext }) => resolveCredentialStore(requestContext));
    const ctx = new RequestContext();
    const older = readStore({ requestContext: ctx });
    const newer = readStore({ requestContext: ctx });
    await vi.waitFor(() => expect(lookups).toHaveLength(2));

    lookups[1]!.resolve(tenant);
    await expect(newer).resolves.toBe(store);
    lookups[0]!.reject(new Error('database unavailable'));
    await expect(older).rejects.toThrow('database unavailable');
    expect(resolveCredentialStore(ctx)).toBe(store);

    // A preparation that starts after the success is newer, so its failure still revokes it.
    const latest = readStore({ requestContext: ctx });
    await vi.waitFor(() => expect(lookups).toHaveLength(3));
    expect(resolveTenantFromRequestContext(ctx)).toBeUndefined();
    lookups[2]!.resolve(undefined);
    await expect(latest).rejects.toThrow('could not be resolved');
    expect(resolveTenantFromRequestContext(ctx)).toBeUndefined();
  });

  it('fails closed when required host policy is absent, even with a valid principal', async () => {
    const provider = vi.fn(() => fakeStore({}));
    setCredentialStoreProvider(provider, async () => undefined);
    const ctx = new RequestContext();
    ctx.set('user', { id: 'sender', organizationId: 'org_1' });
    await expect(prepareCredentialTenant(ctx)).rejects.toThrow('could not be resolved');
    await expect(resolveCredentialStore(ctx)?.getApiKey('openai')).resolves.toBeUndefined();
    expect(provider).not.toHaveBeenCalled();
    await expect(prepareCredentialTenant()).rejects.toThrow('requires a request context');
  });

  it('says why tenant resolution failed and logs non-secret diagnostics', async () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      setCredentialStoreProvider(
        () => fakeStore({}),
        async () => undefined,
      );
      const anonymous = new RequestContext();
      anonymous.set('controller', { resourceId: 'session-1', threadId: 'thread-1' });
      await expect(prepareCredentialTenant(anonymous)).rejects.toThrow(
        'could not be resolved: the request has no authenticated user.',
      );
      expect(warn).toHaveBeenLastCalledWith(
        expect.stringContaining('could not be resolved'),
        expect.objectContaining({
          reason: 'missing-user-context',
          hasUser: false,
          hasControllerResource: true,
          hasControllerThread: true,
          resourceId: 'session-1',
          threadId: 'thread-1',
          contextKeys: expect.arrayContaining(['controller']),
          stack: expect.stringContaining('prepareCredentialTenant'),
        }),
      );

      const authenticated = new RequestContext();
      authenticated.set('user', { id: 'sender', organizationId: 'org_1' });
      await expect(prepareCredentialTenant(authenticated)).rejects.toThrow(
        'could not be resolved: no credential policy applies to this request.',
      );
      expect(warn).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.objectContaining({ reason: 'no-policy-for-principal', hasUser: true }),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain('org_1');
    } finally {
      warn.mockRestore();
    }
  });

  it('ignores the removed principal precedence flag', () => {
    const ctx = new RequestContext();
    ctx.set('user', {
      workosId: 'user_1',
      organizationId: 'org_1',
      orgFirstCredentials: true,
    });
    expect(resolveTenantFromRequestContext(ctx)).toEqual({
      orgId: 'org_1',
      userId: 'user_1',
      credentialScope: 'user',
    });
  });

  it('uses user scope when controller state carries no Factory identity', () => {
    const ctx = new RequestContext();
    ctx.set('user', { workosId: 'user_1', organizationId: 'org_1' });
    ctx.set('controller', { state: { projectPath: '/tmp/x' } });
    expect(resolveTenantFromRequestContext(ctx)).toEqual({
      orgId: 'org_1',
      userId: 'user_1',
      credentialScope: 'user',
    });
  });

  it('ignores malformed user values', () => {
    const ctx = new RequestContext();
    ctx.set('user', 'not-a-user');
    expect(resolveTenantFromRequestContext(ctx)).toBeUndefined();
  });

  it('refuses a tenant whose resolved user id is not a string', () => {
    const ctx = new RequestContext();
    ctx.set('user', { session: { activeOrganizationId: 'org_1' }, user: { id: 7 } });
    expect(resolveTenantFromRequestContext(ctx)).toBeUndefined();
  });

  it('refuses a tenant whose resolved org id is not a string', () => {
    const ctx = new RequestContext();
    ctx.set('user', { session: { activeOrganizationId: 7 }, user: { id: 'prov_5' } });
    expect(resolveTenantFromRequestContext(ctx)).toBeUndefined();
  });
});

describe('gateway credentialStore injection', () => {
  const gatewayOptions = {
    mastraGatewayBaseUrl: 'https://gateway.example.com',
    routeThroughMastraGateway: false,
  };

  it('resolves auth from the injected store instead of the global AuthStorage', () => {
    const gateway = new MastraCodeGateway({
      ...gatewayOptions,
      credentialStore: fakeStore({ anthropic: { type: 'api_key', key: 'tenant-key' } }),
    });

    const auth = gateway.resolveAuth({
      gatewayId: 'mastracode',
      providerId: 'anthropic',
      modelId: 'claude-opus-4-6',
      routerId: 'mastracode/anthropic/claude-opus-4-6',
    });
    expect(auth).toEqual({ apiKey: 'tenant-key', source: 'gateway' });
  });

  it('reports the oauth marker when the injected store holds an OAuth credential', () => {
    const gateway = new MastraCodeGateway({
      ...gatewayOptions,
      credentialStore: fakeStore({
        'openai-codex': { type: 'oauth', refresh: 'r', access: 'a', expires: Date.now() + 60_000 },
      }),
    });

    const auth = gateway.resolveAuth({
      gatewayId: 'mastracode',
      providerId: 'openai',
      modelId: 'gpt-5.2-codex',
      routerId: 'mastracode/openai/gpt-5.2-codex',
    });
    expect(auth).toEqual({ bearerToken: 'oauth', source: 'gateway' });
  });

  it('returns undefined from the injected store when the tenant has no credential', () => {
    const gateway = new MastraCodeGateway({
      ...gatewayOptions,
      credentialStore: fakeStore({}),
    });

    const auth = gateway.resolveAuth({
      gatewayId: 'mastracode',
      providerId: 'xai',
      modelId: 'grok-4',
      routerId: 'mastracode/xai/grok-4',
    });
    expect(auth).toBeUndefined();
  });

  it('getApiKey resolves the tenant credential for the model provider', async () => {
    const gateway = new MastraCodeGateway({
      ...gatewayOptions,
      credentialStore: fakeStore({ xai: { type: 'api_key', key: 'tenant-xai-key' } }),
    });
    await expect(gateway.getApiKey('xai/grok-4')).resolves.toBe('tenant-xai-key');
  });
});
