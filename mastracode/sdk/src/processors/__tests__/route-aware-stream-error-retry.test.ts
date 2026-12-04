import { RequestContext } from '@mastra/core/request-context';
import { describe, expect, it } from 'vitest';
import { advanceHostModelRoute, setHostModelRoute } from '../../agents/model.js';
import { AccountRotationProcessor, requestHasUntriedAccount } from '../../auth/account-rotation-processor.js';
import type { CredentialStore, OAuthAccountRecord } from '../../auth/types.js';
import { MODEL_FALLBACK_STATE_KEY } from '../../model-fallback.js';
import { RouteAwareStreamErrorRetryProcessor } from '../route-aware-stream-error-retry.js';

const route = [
  { id: 'anthropic', label: 'Anthropic', modelId: 'anthropic/claude-fable-5' },
  { id: 'openai', label: 'OpenAI', modelId: 'openai/gpt-5.6-sol' },
];

function rateLimitedRequest(sessionModelId: string, state: Record<string, unknown>) {
  const requestContext = new RequestContext();
  requestContext.set('controller', {
    session: { modelId: sessionModelId },
    threadId: 'thread-1',
    getState: () => state,
  });
  return {
    error: Object.assign(new Error('Rate limited'), { statusCode: 429 }),
    retryCount: 0,
    stepNumber: 0,
    state: {},
    requestContext,
  };
}

function subscriptions(...ids: string[]): CredentialStore {
  const accounts = ids.map(
    (id, index): OAuthAccountRecord => ({
      type: 'oauth-account',
      id,
      label: id,
      addedAt: '2026-11-01T00:00:00.000Z',
      active: index === 0,
      access: `access-${id}`,
      refresh: `refresh-${id}`,
      expires: Date.now() + 3_600_000,
    }),
  );
  return {
    reload: () => {},
    get: () => undefined,
    getStoredApiKey: () => undefined,
    getApiKey: async () => undefined,
    listAccounts: () => accounts,
    getActiveAccount: () => accounts[0],
    activateAccount: (_providerId, id) => accounts.find(account => account.id === id),
  };
}

const retrying = (credentialStore: CredentialStore) =>
  new RouteAwareStreamErrorRetryProcessor({ credentialStore, matchers: [{ match: () => true, maxRetries: 1 }] });

const processor = retrying(subscriptions());

describe('RouteAwareStreamErrorRetryProcessor on a rate limit', () => {
  it('leaves the error to the next model in the route', async () => {
    const args = rateLimitedRequest('anthropic/claude-fable-5', { modelRoute: { entries: route } });

    expect(await processor.processAPIError(args as never)).toBeUndefined();
  });

  it('retries once when a pending hop already reached the last model', async () => {
    const args = rateLimitedRequest('anthropic/claude-fable-5', {
      modelRoute: { entries: route },
      [MODEL_FALLBACK_STATE_KEY]: {
        fromEntryId: 'anthropic',
        toEntryId: 'openai',
        toModelId: 'openai/gpt-5.6-sol',
        threadId: 'thread-1',
        reason: 'pool-exhausted',
        at: '2026-10-05T00:00:00.000Z',
      },
    });

    expect(await processor.processAPIError(args as never)).toEqual({ retry: true });
  });

  it('retries once when the session model is the last in the route', async () => {
    const args = rateLimitedRequest('openai/gpt-5.6-sol', { modelRoute: { entries: route } });

    expect(await processor.processAPIError(args as never)).toEqual({ retry: true });
  });

  it('switches to another Claude subscription instead of waiting on the limited one', async () => {
    const args = rateLimitedRequest('anthropic/claude-fable-5', {});

    expect(await retrying(subscriptions('work', 'home')).processAPIError(args as never)).toBeUndefined();
  });

  it('waits out the limit when another process removed the only other subscription', async () => {
    const args = rateLimitedRequest('anthropic/claude-fable-5', {});
    const store = subscriptions('work', 'home');
    const [work] = store.listAccounts!('anthropic');
    let held = store.listAccounts!('anthropic');
    Object.assign(store, { listAccounts: () => held, reload: () => (held = [work!]) });

    expect(await retrying(store).processAPIError(args as never)).toEqual({ retry: true });
  });

  it('retries a server error that names a rate limit, which rotation reads as an outage and switches nothing for', async () => {
    const args = rateLimitedRequest('anthropic/claude-fable-5', {});
    const error = Object.assign(new Error('Service unavailable'), { statusCode: 503, code: 'rate_limit_exceeded' });

    expect(await retrying(subscriptions('work', 'home')).processAPIError({ ...args, error } as never)).toEqual({
      retry: true,
    });
  });

  it('waits out the limit once on the last subscription, after rotation went through the others', async () => {
    const store = subscriptions('work', 'home');
    const retry = retrying(store);
    const rotation = new AccountRotationProcessor({ credentialStore: store, maxProcessorRetries: 5 });
    const args = rateLimitedRequest('anthropic/claude-fable-5', {});

    expect(await retry.processAPIError(args as never)).toBeUndefined();
    expect(await rotation.processAPIError({ ...args, state: {} } as never)).toEqual({ retry: true });

    // Core counts rotation's switch as a retry before the last subscription fails.
    expect(await retry.processAPIError({ ...args, retryCount: 1 } as never)).toEqual({ retry: true });
    expect(await retry.processAPIError({ ...args, retryCount: 2 } as never)).toBeUndefined();
  });

  it('switches subscription in a subagent, whose request starts from a copy of its parent’s', async () => {
    const store = subscriptions('work', 'home');
    const rotation = () => new AccountRotationProcessor({ credentialStore: store, maxProcessorRetries: 5 });
    const parent = rateLimitedRequest('anthropic/claude-fable-5', {});
    await rotation().processAPIError({ ...parent, state: {} } as never);

    // What core hands a subagent, and a continuation run: the entries in a context of its own, and fresh processor state.
    const subagent = { ...parent, requestContext: new RequestContext(parent.requestContext.entries()) };

    expect(await retrying(store).processAPIError({ ...subagent, state: {} } as never)).toBeUndefined();
    expect(await rotation().processAPIError({ ...subagent, state: {} } as never)).toEqual({ retry: true });
  });

  it('waits out the limit once on the only subscription', async () => {
    const args = rateLimitedRequest('anthropic/claude-fable-5', {});

    expect(await retrying(subscriptions('work')).processAPIError(args as never)).toEqual({ retry: true });
  });

  it('waits out a limit again on a later model step of the same request', async () => {
    const retry = retrying(subscriptions('work'));
    const args = rateLimitedRequest('anthropic/claude-fable-5', {});
    expect(await retry.processAPIError(args as never)).toEqual({ retry: true });

    expect(await retry.processAPIError({ ...args, stepNumber: 1 } as never)).toEqual({ retry: true });
  });

  it('does not wait on a limit when the step already spent its retry on another error', async () => {
    const retry = retrying(subscriptions('work'));
    const args = rateLimitedRequest('anthropic/claude-fable-5', {});
    const outage = Object.assign(new Error('Bad gateway'), { statusCode: 502 });
    expect(await retry.processAPIError({ ...args, error: outage } as never)).toEqual({ retry: true });

    expect(await retry.processAPIError({ ...args, retryCount: 1 } as never)).toBeUndefined();
  });

  it('waits out the limit once when built without a credential store', async () => {
    const args = rateLimitedRequest('anthropic/claude-fable-5', {});
    const retry = new RouteAwareStreamErrorRetryProcessor({ matchers: [{ match: () => true, maxRetries: 1 }] });

    expect(await retry.processAPIError(args as never)).toEqual({ retry: true });
  });

  it('retries nothing it has no matcher for when built with no options at all', async () => {
    const args = rateLimitedRequest('anthropic/claude-fable-5', {});

    expect(await new RouteAwareStreamErrorRetryProcessor().processAPIError(args as never)).toBeUndefined();
  });

  it('waits out the limit once when the route pins one subscription', async () => {
    const args = rateLimitedRequest('anthropic/claude-fable-5', {
      modelRoute: {
        entries: [{ id: 'pinned', label: 'Work', modelId: 'anthropic/claude-fable-5', accountId: 'work' }],
      },
    });

    expect(await retrying(subscriptions('work', 'home')).processAPIError(args as never)).toEqual({ retry: true });
  });
});

describe('requestHasUntriedAccount', () => {
  const rateLimit = Object.assign(new Error('Rate limited'), { statusCode: 429 });

  it('counts the active account as in use when the store marks it only in its list', () => {
    const { requestContext } = rateLimitedRequest('anthropic/claude-fable-5', {});
    const [work] = subscriptions('work').listAccounts!('anthropic');
    const store: CredentialStore = { ...subscriptions(), listAccounts: () => [work!], getActiveAccount: undefined };

    expect(requestHasUntriedAccount({ error: rateLimit, requestContext }, store)).toBe(false);
  });

  it('finds nothing to switch to in a store that only lists accounts', () => {
    const { requestContext } = rateLimitedRequest('anthropic/claude-fable-5', {});
    const store: CredentialStore = { ...subscriptions('work', 'home'), activateAccount: undefined };

    expect(requestHasUntriedAccount({ error: rateLimit, requestContext }, store)).toBe(false);
  });

  it("reads the provider a host route moved on to, not the route's first", () => {
    const { requestContext } = rateLimitedRequest('anthropic/claude-fable-5', {});
    setHostModelRoute(requestContext, [{ modelId: 'anthropic/claude-fable-5' }, { modelId: 'openai/gpt-5.6-sol' }]);
    advanceHostModelRoute(requestContext);
    const anthropic = subscriptions('work', 'home').listAccounts!('anthropic');
    const [solo] = subscriptions('solo').listAccounts!('openai');
    const store: CredentialStore = {
      ...subscriptions(),
      listAccounts: providerId => (providerId === 'anthropic' ? anthropic : [solo!]),
      getActiveAccount: providerId => (providerId === 'anthropic' ? anthropic[0] : solo),
    };

    expect(requestHasUntriedAccount({ error: rateLimit, requestContext }, store)).toBe(false);
  });
});
