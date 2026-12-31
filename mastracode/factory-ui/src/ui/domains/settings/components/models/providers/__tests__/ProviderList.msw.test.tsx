import { MAX_OAUTH_ACCOUNTS_PER_PROVIDER } from '@internal/factory-contract';
import { Toaster } from '@mastra/playground-ui/components/Toaster';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { delay, http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';

import { server } from '../../../../../../../../e2e/ui/msw-server';
import { TEST_BASE_URL, renderWithProviders, waitForMutationsIdle } from '../../../../../../../../e2e/ui/render';
import type {
  CustomProviderCheckFailedResponse,
  CustomProviderCheckFailure,
  CustomProviderCheckResponse,
  CustomProviderInfo,
  OAuthStartResponse,
  ProviderInfo,
} from '../../../../../../../api/types';
import { useAvailableModelsQuery } from '../../../../../../../hooks/useAvailableModels';
import type { AvailableModelOption } from '../../../../../../../hooks/useAvailableModels';
import { ProviderList } from '../ProviderList';
import {
  CHECK_URL,
  CUSTOM_PROVIDERS_URL,
  PROVIDERS_URL,
  customProviderUrl,
  fillCustomEndpoint,
  findCustomRow,
  keyUrl,
  oauthUrl,
  openAddProvider,
  openCustomEndpointForm,
  pasteCodeSession,
  pickCustomRowAction,
  pickRowAction,
  rowFor,
  saveKey,
  stubCustomProviders,
  stubProviders,
} from './provider-list-test-utils';

const deviceCodeSession = (sessionId: string, userCode: string, nextPollMs: number): OAuthStartResponse => ({
  sessionId,
  kind: 'device-code',
  url: 'https://example.com/device',
  userCode,
  instructions: 'Enter this code.',
  expiresAt: Date.now() + 60_000,
  nextPollMs,
});

describe('ProviderList', () => {
  it('shows a skeleton while loading, then only the connected providers', async () => {
    server.use(
      http.get(PROVIDERS_URL, async () => {
        await delay(100);
        return HttpResponse.json({
          providers: [
            { provider: 'openai', source: 'stored' },
            { provider: 'anthropic', source: 'none', oauth: { supported: true, modes: ['paste-code'] } },
          ],
        });
      }),
    );

    renderWithProviders(<ProviderList credentialScope="user" />);

    expect(await screen.findByRole('status', { name: 'Loading providers' })).toBeInTheDocument();
    expect(await screen.findByText('OpenAI')).toBeInTheDocument();
    expect(within(rowFor('openai')).getByText('Key saved')).toBeInTheDocument();
    expect(screen.queryByText('Anthropic')).not.toBeInTheDocument();
  });

  it('connects the Mastra Gateway in one click and offers to add credits when the organization has none', async () => {
    let connected = false;
    server.use(
      http.get(PROVIDERS_URL, () =>
        HttpResponse.json({
          providers: [
            connected
              ? { provider: 'mastra', source: 'stored-user', userCredential: 'api_key', connectWithMastraAccount: true }
              : { provider: 'mastra', source: 'none', connectWithMastraAccount: true },
            { provider: 'anthropic', source: 'none', oauth: { supported: true, modes: ['paste-code'] } },
          ],
        }),
      ),
      http.post(`${PROVIDERS_URL}/mastra/connect`, () => {
        connected = true;
        return HttpResponse.json({ ok: true });
      }),
      http.get(`${PROVIDERS_URL}/mastra/credits`, () =>
        HttpResponse.json({
          remaining: 0,
          unlimited: false,
          canAddCredits: true,
          addCreditsUrl: 'https://projects.mastra.ai/add-credits/org-1',
        }),
      ),
    );
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    const drawer = await openAddProvider(user);
    expect(await within(drawer).findByText('Pay with your organization’s Mastra credits ($0.00 left)')).toBeVisible();
    await user.click(within(drawer).getByRole('button', { name: 'Connect Mastra Gateway' }));

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add provider' })).not.toBeInTheDocument());
    expect(await screen.findByText('No gateway credits left')).toBeInTheDocument();
    expect(within(rowFor('mastra')).getByText('Key saved')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Add credits' })).toHaveAttribute(
      'href',
      'https://projects.mastra.ai/add-credits/org-1',
    );
  });

  it('lets the user remove the Mastra Gateway key Factory created, but not replace it', async () => {
    stubProviders([
      { provider: 'mastra', source: 'stored-user', userCredential: 'api_key', connectWithMastraAccount: true },
    ]);
    server.use(
      http.get(`${PROVIDERS_URL}/mastra/credits`, () =>
        HttpResponse.json({
          remaining: 5,
          unlimited: false,
          canAddCredits: true,
          addCreditsUrl: 'https://projects.mastra.ai/add-credits/org-1',
        }),
      ),
    );
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    await user.click(await screen.findByRole('button', { name: 'Mastra Gateway actions' }));

    expect(await screen.findByRole('menuitem', { name: 'Remove key' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: 'Update key' })).not.toBeInTheDocument();
  });

  it('surfaces a provider list error', async () => {
    server.use(http.get(PROVIDERS_URL, () => HttpResponse.json({ error: 'nope' }, { status: 500 })));

    renderWithProviders(<ProviderList credentialScope="user" />);

    expect(await screen.findByRole('alert')).toHaveTextContent('nope');
  });

  it('offers sign-in providers first and finds API-key providers by search', async () => {
    stubProviders([
      { provider: 'openai', source: 'none' },
      { provider: 'anthropic', source: 'none', oauth: { supported: true, modes: ['paste-code'] } },
      { provider: 'google', source: 'none' },
    ]);
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    const dialog = await openAddProvider(user);
    expect(within(dialog).getByText('Anthropic')).toBeInTheDocument();
    expect(within(dialog).queryByText('OpenAI')).not.toBeInTheDocument();
    expect(within(dialog).getByText('2 more take an API key. Type to find one.')).toBeInTheDocument();

    await user.type(within(dialog).getByLabelText('Search providers'), 'open');
    expect(within(dialog).getByText('OpenAI')).toBeInTheDocument();
    expect(within(dialog).queryByText('Anthropic')).not.toBeInTheDocument();

    await user.type(within(dialog).getByLabelText('Search providers'), 'zzz');
    expect(within(dialog).getByText('No providers match “openzzz”.')).toBeInTheDocument();
  });

  it('saves an API key found in the add dialog and refetches the model catalog', async () => {
    const providers: ProviderInfo[] = [{ provider: 'openai', source: 'none', envVar: 'OPENAI_API_KEY' }];
    const models: AvailableModelOption[] = [];
    let putBody: unknown;
    server.use(
      http.get(PROVIDERS_URL, () => HttpResponse.json({ providers })),
      http.get(`${TEST_BASE_URL}/web/config/models`, () => HttpResponse.json({ models })),
      http.put(keyUrl('openai'), async ({ request }) => {
        putBody = await request.json();
        providers[0] = { provider: 'openai', source: 'stored', envVar: 'OPENAI_API_KEY' };
        models.push({ id: 'openai/gpt-4o', provider: 'openai', modelName: 'gpt-4o', hasApiKey: true });
        return HttpResponse.json({ ok: true });
      }),
    );

    function ModelCatalogProbe() {
      const query = useAvailableModelsQuery();
      return <output aria-label="Model catalog">{(query.data ?? []).map(model => model.id).join(',')}</output>;
    }

    const user = userEvent.setup();
    renderWithProviders(
      <>
        <ProviderList credentialScope="user" />
        <ModelCatalogProbe />
      </>,
    );

    const dialog = await openAddProvider(user);
    await user.type(within(dialog).getByLabelText('Search providers'), 'openai');
    await user.click(within(dialog).getByRole('button', { name: 'Add API key for OpenAI' }));
    await saveKey(user, 'sk-test');

    await waitFor(() => expect(putBody).toEqual({ key: 'sk-test', envVar: 'OPENAI_API_KEY' }));
    await waitFor(() => expect(within(rowFor('openai')).getByText('Key saved')).toBeInTheDocument());
    await waitFor(() =>
      expect(screen.getByRole('status', { name: 'Model catalog' })).toHaveTextContent('openai/gpt-4o'),
    );
  });

  it('shows a removing key as pending with its menu locked, then drops the row', async () => {
    const providers: ProviderInfo[] = [{ provider: 'openai', source: 'stored' }];
    let releaseDelete = () => {};
    const deleteHeld = new Promise<void>(resolve => {
      releaseDelete = resolve;
    });
    let removed = false;
    server.use(
      http.get(PROVIDERS_URL, () => HttpResponse.json({ providers })),
      http.delete(keyUrl('openai'), async () => {
        removed = true;
        await deleteHeld;
        providers.length = 0;
        return HttpResponse.json({ ok: true });
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    await screen.findByText('OpenAI');
    await pickRowAction(user, 'openai', 'Remove key');

    await waitFor(() => expect(removed).toBe(true));
    expect(within(rowFor('openai')).getByText('Removing…')).toBeInTheDocument();
    expect(within(rowFor('openai')).getByRole('button', { name: 'OpenAI actions' })).toBeDisabled();

    releaseDelete();
    await waitFor(() => expect(screen.queryByText('OpenAI')).not.toBeInTheDocument());
  });

  it('signs in with a paste code from the add dialog', async () => {
    const providers: ProviderInfo[] = [
      { provider: 'anthropic', source: 'none', oauth: { supported: true, modes: ['paste-code'] } },
    ];
    let startBody: unknown;
    let completeBody: unknown;
    server.use(
      http.get(PROVIDERS_URL, () => HttpResponse.json({ providers })),
      http.post(oauthUrl('anthropic', 'start'), async ({ request }) => {
        startBody = await request.json();
        return HttpResponse.json(pasteCodeSession('session-1'));
      }),
      http.post(oauthUrl('anthropic', 'complete'), async ({ request }) => {
        completeBody = await request.json();
        providers[0] = { ...providers[0], source: 'oauth-user' };
        return HttpResponse.json({ status: 'complete', ok: true });
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    const dialog = await openAddProvider(user);
    await user.click(within(dialog).getByRole('button', { name: 'Sign in to Anthropic' }));
    await user.type(await screen.findByLabelText('Authorization code'), 'code#state');
    await user.click(screen.getByRole('button', { name: 'Complete sign in' }));

    expect(startBody).toEqual({ mode: 'paste-code' });
    await waitFor(() => expect(completeBody).toEqual({ sessionId: 'session-1', code: 'code#state' }));
    await waitFor(() => expect(within(rowFor('anthropic')).getByText('Signed in')).toBeInTheDocument());
  });

  it('shows a failed sign-in start in the add dialog and forgets it once the dialog closes', async () => {
    stubProviders([{ provider: 'anthropic', source: 'none', oauth: { supported: true, modes: ['paste-code'] } }]);
    server.use(
      http.post(oauthUrl('anthropic', 'start'), () =>
        HttpResponse.json({ error: 'Anthropic sign-in is unavailable' }, { status: 503 }),
      ),
    );
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    const dialog = await openAddProvider(user);
    await user.click(within(dialog).getByRole('button', { name: 'Sign in to Anthropic' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Anthropic sign-in is unavailable');
    expect(within(dialog).getByRole('button', { name: 'Sign in to Anthropic' })).toBeEnabled();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add provider' })).not.toBeInTheDocument());
    const reopened = await openAddProvider(user);
    expect(within(reopened).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('polls a device-code sign-in until it completes', async () => {
    const providers: ProviderInfo[] = [
      { provider: 'xai', source: 'none', oauth: { supported: true, modes: ['device-code'] } },
    ];
    let pollCount = 0;
    server.use(
      http.get(PROVIDERS_URL, () => HttpResponse.json({ providers })),
      http.post(oauthUrl('xai', 'start'), () => HttpResponse.json(deviceCodeSession('session-2', 'GROK-123', 100))),
      http.post(oauthUrl('xai', 'poll'), () => {
        pollCount += 1;
        if (pollCount === 1) return HttpResponse.json({ status: 'pending', nextPollMs: 100 });
        providers[0] = { ...providers[0], source: 'oauth-user' };
        return HttpResponse.json({ status: 'complete', ok: true });
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    const dialog = await openAddProvider(user);
    await user.click(within(dialog).getByRole('button', { name: 'Sign in to xAI' }));

    expect(await screen.findByText('GROK-123')).toBeInTheDocument();
    await waitFor(() => expect(within(rowFor('xai')).getByText('Signed in')).toBeInTheDocument());
  });

  it('closes a device-code sign-in once persisted, without a stale second poll', async () => {
    const providers: ProviderInfo[] = [
      { provider: 'openai', source: 'none', oauth: { supported: true, modes: ['device-code'] } },
    ];
    let pollCount = 0;
    server.use(
      http.get(PROVIDERS_URL, () => HttpResponse.json({ providers })),
      http.post(oauthUrl('openai', 'start'), () =>
        HttpResponse.json(deviceCodeSession('session-race', 'OPENAI-123', 10)),
      ),
      http.post(oauthUrl('openai', 'poll'), async () => {
        pollCount += 1;
        if (pollCount > 1) {
          await delay(50);
          return HttpResponse.error();
        }
        await delay(20);
        providers[0] = { ...providers[0], source: 'oauth-user' };
        return HttpResponse.json({ status: 'complete', ok: true });
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    const dialog = await openAddProvider(user);
    await user.click(within(dialog).getByRole('button', { name: 'Sign in to OpenAI' }));

    await waitFor(() => expect(within(rowFor('openai')).getByText('Signed in')).toBeInTheDocument());
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(pollCount).toBe(1);
  });

  it('signs out from the row menu', async () => {
    const providers: ProviderInfo[] = [
      { provider: 'anthropic', source: 'oauth-user', oauth: { supported: true, modes: ['paste-code'] } },
    ];
    let signedOut = false;
    server.use(
      http.get(PROVIDERS_URL, () => HttpResponse.json({ providers })),
      http.delete(`${PROVIDERS_URL}/anthropic/oauth`, () => {
        signedOut = true;
        providers[0] = { ...providers[0], source: 'none' };
        return HttpResponse.json({ ok: true });
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    await screen.findByText('Anthropic');
    await pickRowAction(user, 'anthropic', 'Sign out');

    await waitFor(() => expect(signedOut).toBe(true));
    await waitFor(() => expect(screen.queryByText('Anthropic')).not.toBeInTheDocument());
  });
});

describe('ProviderList custom endpoints', () => {
  const myLlm: CustomProviderInfo = {
    id: 'my-llm',
    name: 'my-llm',
    url: 'https://api.example.com/v1',
    hasApiKey: true,
    authScheme: 'bearer',
    headers: [],
    models: ['model-a', 'model-b'],
    scope: 'user',
    lastCheck: { at: '2026-11-26T10:00:00.000Z', ok: true },
  };

  it('lists an endpoint with its URL and model count, with its own actions instead of key actions', async () => {
    // The provider catalog reports the endpoint too; it must not also be drawn
    // as a built-in provider whose key can be updated.
    stubProviders([
      { provider: 'openai', source: 'stored' },
      { provider: 'my-llm', source: 'stored', custom: true },
    ]);
    stubCustomProviders([myLlm]);
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    const row = await findCustomRow('my-llm');
    expect(within(row).getByText('https://api.example.com/v1')).toBeInTheDocument();
    expect(within(row).getByText('2 models')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /actions$/ })).toHaveLength(2);

    await user.click(within(row).getByRole('button', { name: 'my-llm actions' }));
    expect(await screen.findByRole('menuitem', { name: 'Edit' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Remove' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Update key' })).not.toBeInTheDocument();
  });

  it('marks an endpoint this server refuses to call and keeps it editable', async () => {
    stubProviders([]);
    stubCustomProviders([
      {
        ...myLlm,
        url: 'http://10.0.0.5/v1',
        urlProblem: 'Use an HTTPS address: a hosted Factory only calls custom endpoints over HTTPS.',
      },
    ]);
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    const row = await findCustomRow('my-llm');
    expect(within(row).getByText('URL not allowed')).toBeInTheDocument();
    expect(within(row).queryByText('2 models')).not.toBeInTheDocument();

    await user.click(within(row).getByRole('button', { name: 'my-llm actions' }));
    expect(await screen.findByRole('menuitem', { name: 'Edit' })).toBeInTheDocument();
  });

  it('adds an endpoint from the Add provider dialog, even when no provider matches the search', async () => {
    const saved: CustomProviderInfo[] = [];
    let postBody: unknown;
    stubProviders([{ provider: 'openai', source: 'none' }]);
    server.use(
      http.get(CUSTOM_PROVIDERS_URL, () => HttpResponse.json({ providers: saved })),
      http.post(CUSTOM_PROVIDERS_URL, async ({ request }) => {
        postBody = await request.json();
        saved.push(myLlm);
        return HttpResponse.json({ ok: true, provider: myLlm });
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    const dialog = await openAddProvider(user);
    await user.type(within(dialog).getByLabelText('Search providers'), 'no-such-provider');
    expect(within(dialog).getByText(/No providers match/)).toBeInTheDocument();

    const form = await openCustomEndpointForm(user, dialog);
    await fillCustomEndpoint(user, form, {
      name: 'my-llm',
      url: 'https://api.example.com/v1',
      models: ['model-a', 'model-b'],
    });
    await user.click(within(form).getByRole('button', { name: 'Test & save' }));

    await waitFor(() =>
      expect(postBody).toEqual({
        name: 'my-llm',
        url: 'https://api.example.com/v1',
        authScheme: 'bearer',
        headers: [],
        models: ['model-a', 'model-b'],
        scope: 'user',
        check: true,
      }),
    );
    expect(await findCustomRow('my-llm')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('keeps the form open with the server message when saving fails', async () => {
    stubProviders([{ provider: 'openai', source: 'none' }]);
    server.use(
      http.post(CUSTOM_PROVIDERS_URL, () =>
        HttpResponse.json(
          { error: 'provider_name_taken', message: '"OpenAI" is already a built-in provider. Choose another name.' },
          { status: 409 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    const form = await openCustomEndpointForm(user, await openAddProvider(user));
    await fillCustomEndpoint(user, form, { name: 'OpenAI', url: 'https://proxy.example.com/v1', models: ['gpt'] });
    await user.click(within(form).getByRole('button', { name: 'Test & save' }));

    expect(await within(form).findByText(/already a built-in provider/)).toBeInTheDocument();
  });

  it('edits an endpoint without sending its key again', async () => {
    let postBody: unknown;
    stubProviders([]);
    stubCustomProviders([myLlm]);
    server.use(
      http.post(CUSTOM_PROVIDERS_URL, async ({ request }) => {
        postBody = await request.json();
        return HttpResponse.json({ ok: true, provider: { ...myLlm, url: 'https://api.example.com/v2' } });
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    await pickCustomRowAction(user, 'my-llm', 'Edit');
    const form = await screen.findByRole('dialog', { name: 'Edit my-llm' });
    const url = within(form).getByPlaceholderText('https://api.example.com/v1');
    await user.clear(url);
    await user.type(url, 'https://api.example.com/v2');
    await user.click(within(form).getByRole('button', { name: 'Test & save' }));

    await waitFor(() =>
      expect(postBody).toEqual({
        name: 'my-llm',
        url: 'https://api.example.com/v2',
        authScheme: 'bearer',
        headers: [],
        models: ['model-a', 'model-b'],
        previousId: 'my-llm',
        scope: 'user',
        check: true,
      }),
    );
  });

  it('keeps the form open and asks for the key when the server needs it again', async () => {
    stubProviders([]);
    stubCustomProviders([myLlm]);
    server.use(
      http.post(CUSTOM_PROVIDERS_URL, () =>
        HttpResponse.json(
          {
            error: 'api_key_required',
            message: 'Enter the API key again: the saved key is only kept while the URL stays on the same host.',
          },
          { status: 400 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    await pickCustomRowAction(user, 'my-llm', 'Edit');
    const form = await screen.findByRole('dialog', { name: 'Edit my-llm' });
    const url = within(form).getByPlaceholderText('https://api.example.com/v1');
    await user.clear(url);
    await user.type(url, 'https://elsewhere.example.com/v1');
    await user.click(within(form).getByRole('button', { name: 'Test & save' }));

    expect(await within(form).findByText(/Enter the API key again/)).toBeInTheDocument();
  });

  it('removes an endpoint from its row menu', async () => {
    const saved: CustomProviderInfo[] = [myLlm];
    let removedWith: string | undefined;
    stubProviders([]);
    server.use(
      http.get(CUSTOM_PROVIDERS_URL, () => HttpResponse.json({ providers: saved })),
      http.delete(customProviderUrl('my-llm'), ({ request }) => {
        removedWith = new URL(request.url).search;
        saved.length = 0;
        return HttpResponse.json({ ok: true });
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    await pickCustomRowAction(user, 'my-llm', 'Remove');

    await waitFor(() => expect(removedWith).toBe('?scope=user'));
    await waitFor(() => expect(screen.queryByText('my-llm')).not.toBeInTheDocument());
  });

  // Only a passing check may show the endpoint as connected; a row with models but no check used to.
  it.each([
    { lastCheck: { at: '2026-11-26T10:00:00.000Z', ok: true }, status: '2 models' },
    { lastCheck: undefined, status: 'Not verified' },
    { lastCheck: { at: '2026-11-26T10:00:00.000Z', ok: false, message: 'HTTP 401' }, status: 'Check failed' },
  ])('shows $status for the last check of the endpoint', async ({ lastCheck, status }) => {
    stubProviders([]);
    stubCustomProviders([{ ...myLlm, lastCheck }]);
    renderWithProviders(<ProviderList credentialScope="user" />);

    expect(within(await findCustomRow('my-llm')).getByText(status)).toBeInTheDocument();
  });

  it('records a row test on the saved endpoint and shows its result', async () => {
    let saved: CustomProviderInfo = { ...myLlm, lastCheck: undefined };
    let checkBody: unknown;
    const failure: CustomProviderCheckFailure = { kind: 'http', status: 403, message: 'HTTP 403 Forbidden' };
    stubProviders([]);
    server.use(
      http.get(CUSTOM_PROVIDERS_URL, () => HttpResponse.json({ providers: [saved] })),
      http.post(CHECK_URL, async ({ request }) => {
        checkBody = await request.json();
        saved = { ...saved, lastCheck: { at: '2026-11-26T10:00:00.000Z', ok: false, message: failure.message } };
        const response: CustomProviderCheckResponse = {
          ok: true,
          check: { models: { ok: false, failure, latencyMs: 30 } },
          provider: saved,
        };
        return HttpResponse.json(response);
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    await pickCustomRowAction(user, 'my-llm', 'Test connection');

    expect(await within(await findCustomRow('my-llm')).findByText('Check failed')).toBeVisible();
    expect(checkBody).toEqual({ previousId: 'my-llm', scope: 'user' });
  });

  const URL_UNDER_TEST = 'https://api.example.com/v1';

  /** Lists `models` for every draft check. */
  function serveListing(models: string[]) {
    const response: CustomProviderCheckResponse = { ok: true, check: { models: { ok: true, models, latencyMs: 20 } } };
    server.use(http.post(CHECK_URL, () => HttpResponse.json(response)));
  }

  it('refuses a failing Test & save with the endpoint detail, then saves untested with Save anyway', async () => {
    const bodies: unknown[] = [];
    const refused: CustomProviderCheckFailedResponse = {
      error: 'custom_endpoint_check_failed',
      message: 'The connection test failed, so the provider was not saved.',
      failure: { kind: 'http', status: 403, message: 'HTTP 403 Forbidden', detail: 'Your IP is not allowed.' },
    };
    serveListing(['gpt-a', 'gpt-b']);
    stubProviders([{ provider: 'openai', source: 'none' }]);
    server.use(
      http.post(CUSTOM_PROVIDERS_URL, async ({ request }) => {
        const body = await request.json();
        bodies.push(body);
        if (bodies.length === 1) return HttpResponse.json(refused, { status: 422 });
        return HttpResponse.json({ ok: true, provider: myLlm });
      }),
    );
    const user = userEvent.setup();
    const { client } = renderWithProviders(<ProviderList credentialScope="user" />);
    const form = await openCustomEndpointForm(user, await openAddProvider(user));

    // A typed ID the endpoint does not list is kept next to a listed one.
    await fillCustomEndpoint(user, form, { name: 'my-llm', url: URL_UNDER_TEST, models: ['my-finetune'] });
    await user.click(within(form).getByRole('button', { name: 'Test' }));
    await user.click(within(form).getByRole('combobox', { name: 'Models' }));
    await user.click(await screen.findByRole('option', { name: 'gpt-a' }));
    await user.keyboard('{Escape}');
    await user.click(within(form).getByRole('button', { name: 'Test & save' }));

    expect(await within(form).findByRole('alert')).toHaveTextContent('Your IP is not allowed.');
    await user.click(within(form).getByRole('button', { name: 'Save anyway' }));

    await waitFor(() => expect(bodies).toHaveLength(2));
    await waitForMutationsIdle(client);
    const saved = {
      name: 'my-llm',
      url: URL_UNDER_TEST,
      authScheme: 'bearer',
      headers: [],
      models: ['my-finetune', 'gpt-a'],
      scope: 'user',
    };
    expect(bodies).toEqual([{ ...saved, check: true }, saved]);
  });

  it('keeps a saved secret header by sending its name only, and sends a typed secret value', async () => {
    let postBody: unknown;
    stubProviders([]);
    stubCustomProviders([{ ...myLlm, headers: [{ name: 'X-Org', secret: true }] }]);
    server.use(
      http.post(CUSTOM_PROVIDERS_URL, async ({ request }) => {
        postBody = await request.json();
        return HttpResponse.json({ ok: true, provider: myLlm });
      }),
    );
    const user = userEvent.setup();
    const { client } = renderWithProviders(<ProviderList credentialScope="user" />);

    await pickCustomRowAction(user, 'my-llm', 'Edit');
    const form = await screen.findByRole('dialog', { name: 'Edit my-llm' });
    await user.click(within(form).getByRole('button', { name: 'Add header' }));
    await user.type(within(form).getByRole('textbox', { name: 'Header 2 name' }), 'X-Team');
    await user.type(within(form).getByLabelText('Header 2 value', { exact: true }), 'research');
    await user.click(within(form).getByRole('button', { name: 'Test & save' }));

    await waitFor(() =>
      expect(postBody).toEqual(
        expect.objectContaining({
          headers: [
            { name: 'X-Org', secret: true },
            { name: 'X-Team', value: 'research', secret: true },
          ],
        }),
      ),
    );
    await waitForMutationsIdle(client);
  });

  it('does not add the models listed for one URL in bulk after the URL changes', async () => {
    serveListing(['a-1', 'a-2', 'a-3']);
    stubProviders([{ provider: 'openai', source: 'none' }]);
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);
    const form = await openCustomEndpointForm(user, await openAddProvider(user));
    const url = within(form).getByPlaceholderText('https://api.example.com/v1');

    await user.type(url, 'https://a.example/v1');
    await user.click(within(form).getByRole('button', { name: 'Test' }));
    expect(await within(form).findByRole('button', { name: 'Add all 3 listed models' })).toBeInTheDocument();
    await user.clear(url);
    await user.type(url, 'https://b.example/v1');

    expect(within(form).queryByRole('button', { name: /listed model/ })).not.toBeInTheDocument();
  });
});

describe('ProviderList with several subscriptions of one provider', () => {
  const claude = (accounts: ProviderInfo['accounts']): ProviderInfo => ({
    provider: 'anthropic',
    source: 'oauth-user',
    userCredential: 'oauth',
    oauth: { supported: true, modes: ['paste-code'] },
    accounts,
  });
  const WORK = { id: 'acc-work', scope: 'user' as const, label: 'work@example.com' };
  const HOME = { id: 'acc-home', scope: 'user' as const };

  const accountRow = async (label: string) => {
    const row = (await screen.findByText(label)).closest('li');
    if (!(row instanceof HTMLElement)) throw new Error(`Account row not found for ${label}`);
    return row;
  };

  it('adds another Claude account from the row menu and lists both', async () => {
    const providers = [claude([WORK])];
    let startBody: unknown;
    server.use(
      http.get(PROVIDERS_URL, () => HttpResponse.json({ providers })),
      http.post(oauthUrl('anthropic', 'start'), async ({ request }) => {
        startBody = await request.json();
        return HttpResponse.json(pasteCodeSession('session-add'));
      }),
      http.post(oauthUrl('anthropic', 'complete'), () => {
        providers[0] = claude([WORK, HOME]);
        return HttpResponse.json({ status: 'complete', ok: true });
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    await screen.findByText('Anthropic');
    expect(screen.queryByText('Account 2')).not.toBeInTheDocument();
    await pickRowAction(user, 'anthropic', 'Add another account');
    await user.type(await screen.findByLabelText('Authorization code'), 'code#state');
    await user.click(screen.getByRole('button', { name: 'Complete sign in' }));

    expect(startBody).toEqual({ mode: 'paste-code', addAccount: true });
    expect(await accountRow('Account 2')).toBeInTheDocument();
    expect(within(await accountRow('work@example.com')).queryByText('Signed in')).not.toBeInTheDocument();
    expect(within(rowFor('anthropic')).getByText('Signed in')).toBeInTheDocument();
  });

  it('says a subscription added again was already signed in, and lists no second account', async () => {
    stubProviders([claude([WORK])]);
    server.use(
      http.post(oauthUrl('anthropic', 'start'), () => HttpResponse.json(pasteCodeSession('session-again'))),
      http.post(oauthUrl('anthropic', 'complete'), () =>
        HttpResponse.json({ status: 'complete', ok: true, alreadySignedIn: { label: 'work@example.com' } }),
      ),
    );
    const user = userEvent.setup();
    renderWithProviders(
      <>
        <ProviderList credentialScope="user" />
        <Toaster />
      </>,
    );

    await screen.findByText('Anthropic');
    await pickRowAction(user, 'anthropic', 'Add another account');
    await user.type(await screen.findByLabelText('Authorization code'), 'code#state');
    await user.click(screen.getByRole('button', { name: 'Complete sign in' }));

    expect(
      await screen.findByText(
        'work@example.com is already signed in. Its sign-in was renewed, and no account was added.',
      ),
    ).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.queryByText('Account 2')).not.toBeInTheDocument();
  });

  it("shows a sole account's name and whose it is, and renames it from the provider menu", async () => {
    stubProviders([claude([{ ...WORK, label: 'Work', owner: 'work@example.com' }])]);
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    const row = await accountRow('Work');
    expect(within(row).getByText('work@example.com')).toBeInTheDocument();
    expect(within(row).getByText('Anthropic')).toBeInTheDocument();
    await pickRowAction(user, 'anthropic', 'Rename account');

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Signed in as work@example.com.')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Account name')).toHaveValue('Work');
  });

  it('offers no further account once the provider holds as many as it can', async () => {
    const held = Array.from({ length: MAX_OAUTH_ACCOUNTS_PER_PROVIDER }, (_, n) => ({
      id: `acc-${n}`,
      scope: 'user' as const,
    }));
    stubProviders([claude(held)]);
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    await screen.findByText(`Account ${MAX_OAUTH_ACCOUNTS_PER_PROVIDER}`);
    await user.click(within(rowFor('anthropic')).getByRole('button', { name: 'Anthropic actions' }));

    expect(await screen.findByRole('menuitem', { name: 'Sign out of all accounts' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Add another account' })).not.toBeInTheDocument();
  });

  it('ends a sign-in the server refuses because the provider filled up meanwhile', async () => {
    stubProviders([claude([WORK])]);
    const refusal = `Anthropic already holds ${MAX_OAUTH_ACCOUNTS_PER_PROVIDER} accounts. Remove one to add another.`;
    let attempts = 0;
    server.use(
      http.post(oauthUrl('anthropic', 'start'), () => HttpResponse.json(pasteCodeSession('session-full'))),
      http.post(oauthUrl('anthropic', 'complete'), () => {
        attempts += 1;
        return HttpResponse.json({ error: 'account_limit_reached', message: refusal }, { status: 409 });
      }),
      // The server drops a sign-in it refuses for want of room.
      http.delete(`${PROVIDERS_URL}/anthropic/oauth/session/session-full`, () =>
        HttpResponse.json({ error: 'session_not_found' }, { status: 404 }),
      ),
    );
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    await screen.findByText('Anthropic');
    await pickRowAction(user, 'anthropic', 'Add another account');
    await user.type(await screen.findByLabelText('Authorization code'), 'code#state');
    await user.click(screen.getByRole('button', { name: 'Complete sign in' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(refusal);
    expect(screen.queryByRole('button', { name: 'Complete sign in' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Authorization code')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Open authorization page' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.keyboard('{Enter}');

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(attempts).toBe(1);
  });

  it('removes one account and keeps the provider on the other', async () => {
    const providers = [claude([WORK, HOME])];
    let removed: string | undefined;
    server.use(
      http.get(PROVIDERS_URL, () => HttpResponse.json({ providers })),
      http.delete(`${PROVIDERS_URL}/anthropic/oauth/accounts/:accountId`, ({ params }) => {
        removed = String(params.accountId);
        providers[0] = claude([WORK]);
        return HttpResponse.json({ ok: true });
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    await user.click(
      within(await accountRow('Account 2')).getByRole('button', { name: 'Anthropic Account 2 actions' }),
    );
    await user.click(await screen.findByRole('menuitem', { name: 'Remove account' }));

    await waitFor(() => expect(removed).toBe('acc-home'));
    await waitFor(() => expect(screen.queryByText('Account 2')).not.toBeInTheDocument());
    expect(within(rowFor('anthropic')).getByText('Signed in')).toBeInTheDocument();
  });

  it('renames one account', async () => {
    const providers = [claude([WORK, HOME])];
    let renamed: unknown;
    server.use(
      http.get(PROVIDERS_URL, () => HttpResponse.json({ providers })),
      http.patch(`${PROVIDERS_URL}/anthropic/oauth/accounts/acc-home`, async ({ request }) => {
        renamed = await request.json();
        providers[0] = claude([WORK, { ...HOME, label: 'Home' }]);
        return HttpResponse.json({ ok: true });
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    await user.click(
      within(await accountRow('Account 2')).getByRole('button', { name: 'Anthropic Account 2 actions' }),
    );
    await user.click(await screen.findByRole('menuitem', { name: 'Rename' }));
    const input = await screen.findByLabelText('Account name');
    expect(input).toHaveValue('Account 2');
    await user.clear(input);
    await user.type(input, 'Home{Enter}');

    await waitFor(() => expect(renamed).toEqual({ label: 'Home' }));
    expect(await accountRow('Home')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('shows whose subscription a renamed account is, and only once for one that kept its email', async () => {
    stubProviders([
      claude([
        { ...WORK, owner: 'work@example.com' },
        { ...HOME, label: 'Home', owner: 'home@example.com' },
      ]),
    ]);
    renderWithProviders(<ProviderList credentialScope="user" />);

    expect(within(await accountRow('Home')).getByText('home@example.com')).toBeInTheDocument();
    expect(within(await accountRow('work@example.com')).getAllByText('work@example.com')).toHaveLength(1);
  });

  it('signs in again to the one account whose sign-in expired', async () => {
    stubProviders([claude([WORK, { ...HOME, expired: true }])]);
    let startBody: unknown;
    server.use(
      http.post(oauthUrl('anthropic', 'start'), async ({ request }) => {
        startBody = await request.json();
        return HttpResponse.json(pasteCodeSession('session-again'));
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    const expired = await accountRow('Account 2');
    expect(within(expired).getByText('Sign-in expired')).toBeInTheDocument();
    expect(within(await accountRow('work@example.com')).queryByText('Signed in')).not.toBeInTheDocument();
    await user.click(within(expired).getByRole('button', { name: 'Anthropic Account 2 actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign in again' }));

    await waitFor(() => expect(startBody).toEqual({ mode: 'paste-code', accountId: 'acc-home' }));
    expect(await screen.findByLabelText('Authorization code')).toBeInTheDocument();
  });

  it('names an account menu after its provider, so the “Work” accounts of two providers are told apart', async () => {
    const work = { id: 'acc-work', scope: 'user' as const, label: 'Work' };
    stubProviders([claude([work, HOME]), { ...claude([work, HOME]), provider: 'github-copilot' }]);
    renderWithProviders(<ProviderList credentialScope="user" />);

    expect(await screen.findByRole('button', { name: 'Anthropic Work actions' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'GitHub Copilot Work actions' })).toBeInTheDocument();
  });

  it('says an expired sign-in once, on each account, when every account of the provider expired', async () => {
    stubProviders([
      {
        ...claude([
          { ...WORK, expired: true },
          { ...HOME, expired: true },
        ]),
        userCredentialExpired: true,
      },
    ]);
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    const home = await accountRow('Account 2');
    expect(within(home).getByText('Sign-in expired')).toBeInTheDocument();
    expect(within(await accountRow('work@example.com')).getByText('Sign-in expired')).toBeInTheDocument();
    expect(within(rowFor('anthropic')).queryByText('Sign-in expired')).not.toBeInTheDocument();
    await user.click(within(home).getByRole('button', { name: 'Anthropic Account 2 actions' }));
    expect(await screen.findByRole('menuitem', { name: 'Sign in again' })).toBeInTheDocument();
  });

  it('locks the provider’s own menu while one of its accounts is being removed', async () => {
    const providers = [claude([WORK, HOME])];
    let releaseDelete = () => {};
    const deleteHeld = new Promise<void>(resolve => {
      releaseDelete = resolve;
    });
    let removing = false;
    server.use(
      http.get(PROVIDERS_URL, () => HttpResponse.json({ providers })),
      http.delete(`${PROVIDERS_URL}/anthropic/oauth/accounts/:accountId`, async () => {
        removing = true;
        await deleteHeld;
        providers[0] = claude([WORK]);
        return HttpResponse.json({ ok: true });
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    await user.click(
      within(await accountRow('Account 2')).getByRole('button', { name: 'Anthropic Account 2 actions' }),
    );
    await user.click(await screen.findByRole('menuitem', { name: 'Remove account' }));

    await waitFor(() => expect(removing).toBe(true));
    expect(within(await accountRow('Account 2')).getByText('Removing…')).toBeInTheDocument();
    expect(within(rowFor('anthropic')).getByRole('button', { name: 'Anthropic actions' })).toBeDisabled();

    releaseDelete();
    await waitFor(() => expect(screen.queryByText('Account 2')).not.toBeInTheDocument());
    expect(within(rowFor('anthropic')).getByRole('button', { name: 'Anthropic actions' })).toBeEnabled();
  });

  it('offers no further account on a server that lists none, where a sign-in would replace the held one', async () => {
    stubProviders([claude(undefined)]);
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    await screen.findByText('Anthropic');
    await user.click(within(rowFor('anthropic')).getByRole('button', { name: 'Anthropic actions' }));

    expect(await screen.findByRole('menuitem', { name: 'Sign out' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Add another account' })).not.toBeInTheDocument();
  });

  it('signs out of every account at once from the provider row', async () => {
    const providers = [claude([WORK, HOME])];
    let signedOut = false;
    server.use(
      http.get(PROVIDERS_URL, () => HttpResponse.json({ providers })),
      http.delete(`${PROVIDERS_URL}/anthropic/oauth`, () => {
        signedOut = true;
        providers[0] = { provider: 'anthropic', source: 'none', oauth: { supported: true, modes: ['paste-code'] } };
        return HttpResponse.json({ ok: true });
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<ProviderList credentialScope="user" />);

    await screen.findByText('Account 2');
    await pickRowAction(user, 'anthropic', 'Sign out of all accounts');

    await waitFor(() => expect(signedOut).toBe(true));
    await waitFor(() => expect(screen.queryByText('Anthropic')).not.toBeInTheDocument());
  });
});
