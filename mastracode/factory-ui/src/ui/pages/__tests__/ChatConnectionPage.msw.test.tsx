import { SidebarProvider } from '@mastra/playground-ui/components/Sidebar';
import userEvent from '@testing-library/user-event';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';

import { server } from '../../../../e2e/ui/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '../../../../e2e/ui/render';
import type { ConnectedChannelAccount } from '../../domains/settings/services/channelAccounts';
import { OverlaysProvider } from '../../lib/overlays';
import { DiscordConnectionPage, SlackConnectionPage } from '../ChatConnectionPage';

const slackLink: ConnectedChannelAccount = {
  platform: 'slack',
  externalTeamId: 'T00000001',
  externalUserId: 'U00000001',
  externalTeamName: 'Example Workspace',
  externalUserName: 'Test User',
  defaultFactoryProjectId: 'fp-1',
  linkedAt: '2026-01-15T12:00:00.000Z',
};

function mockAccounts(accounts: ConnectedChannelAccount[], canConnect = true) {
  server.use(http.get(`${TEST_BASE_URL}/web/channel-accounts`, () => HttpResponse.json({ accounts, canConnect })));
}

function mockFactories() {
  server.use(
    http.get(`${TEST_BASE_URL}/web/factory/projects`, () =>
      HttpResponse.json({
        projects: [
          { id: 'fp-1', name: 'Primary Factory', repositories: [] },
          { id: 'fp-2', name: 'Secondary Factory', repositories: [] },
        ],
      }),
    ),
  );
}

function renderPage(platform = 'slack') {
  mockFactories();
  return renderWithProviders(
    <MemoryRouter initialEntries={[`/factories/fp-1/settings/connections/${platform}`]}>
      <SidebarProvider storageKey="slack-connection-page-test" mobileBreakpoint={0}>
        <OverlaysProvider>
          <Routes>
            <Route path="/factories/:factoryId/settings/connections/slack" element={<SlackConnectionPage />} />
            <Route path="/factories/:factoryId/settings/connections/discord" element={<DiscordConnectionPage />} />
          </Routes>
        </OverlaysProvider>
      </SidebarProvider>
    </MemoryRouter>,
  );
}

describe('DiscordConnectionPage', () => {
  const mockDiscord = (accounts: ConnectedChannelAccount[]) =>
    server.use(
      http.get(`${TEST_BASE_URL}/web/channel-accounts`, () =>
        HttpResponse.json({ platform: 'discord', accounts, canConnect: true }),
      ),
    );

  it('offers Discord authentication when no account is linked', async () => {
    mockDiscord([]);

    renderPage('discord');

    expect(await screen.findByRole('button', { name: /Discord.*Not connected.*Connect Discord/ })).toBeEnabled();
    expect(screen.getByText('Start and continue Factory sessions from Discord.')).toBeInTheDocument();
    expect(screen.queryByText(/Slack/)).not.toBeInTheDocument();
  });

  it('names a linked person and no workspace', async () => {
    mockDiscord([{ ...slackLink, platform: 'discord', externalTeamId: 'discord', externalTeamName: undefined }]);

    renderPage('discord');

    expect(await screen.findByRole('combobox', { name: 'Default factory for Test User' })).toBeInTheDocument();
    expect(screen.queryByText(/workspace/i)).not.toBeInTheDocument();
  });

  it.each([
    ['slack', 'discord', 'Slack is not set up for this factory.'],
    ['discord', 'slack', 'Discord is not set up for this factory.'],
  ])('says %s is not set up on a factory that runs on %s', async (page, platform, message) => {
    server.use(
      http.get(`${TEST_BASE_URL}/web/channel-accounts`, () =>
        HttpResponse.json({ platform, accounts: [], canConnect: true }),
      ),
    );

    renderPage(page);

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Connect/ })).not.toBeInTheDocument();
  });
});

describe('SlackConnectionPage', () => {
  it('given an old server with no channel route, when rendered, then it shows the not-configured card instead of a parse error', async () => {
    server.use(
      http.get(`${TEST_BASE_URL}/web/channel-accounts`, () =>
        HttpResponse.html('<!doctype html><html><body>app shell</body></html>'),
      ),
    );

    renderPage();

    expect(await screen.findByText(/Slack is not set up for this factory/)).toBeInTheDocument();
    expect(screen.queryByText(/is not valid JSON/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Connect Slack/ })).not.toBeInTheDocument();
  });

  it('given the server reports the Slack integration is not registered, when rendered, then it states the fact without naming env vars', async () => {
    server.use(
      http.get(`${TEST_BASE_URL}/web/channel-accounts`, () =>
        HttpResponse.json({ accounts: [], canConnect: false, reason: 'not_registered' }),
      ),
    );

    renderPage();

    expect(await screen.findByText(/Slack is not set up for this factory/)).toBeInTheDocument();
    expect(screen.queryByText(/SLACK_APP_SIGNING_SECRET/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Connect Slack/ })).not.toBeInTheDocument();
  });

  it('given a linked account, when rendered, then it identifies the workspace, user, link date, and default factory', async () => {
    mockAccounts([slackLink]);

    renderPage();
    const user = userEvent.setup();

    await screen.findByText('Example Workspace');
    const connectionSection = (await screen.findByRole('heading', { level: 2, name: 'Connection' })).closest('section');
    if (!connectionSection) throw new Error('Connection section not found');

    const workspaceName = within(connectionSection).getByText('Example Workspace');
    await user.hover(workspaceName);
    expect(await screen.findByText('Workspace ID: T00000001')).toBeInTheDocument();

    const accountName = within(connectionSection).getByText('Test User');
    await user.hover(accountName);
    expect(await screen.findByText('Slack user ID: U00000001')).toBeInTheDocument();

    const linkedAt = new Intl.DateTimeFormat(undefined, { dateStyle: 'long', timeStyle: 'short' }).format(
      new Date(slackLink.linkedAt),
    );
    expect(within(connectionSection).getByText(`Connected ${linkedAt}`)).toBeInTheDocument();
    expect(screen.getByText('Start and continue Factory sessions from Slack.')).toBeInTheDocument();

    const sessionBehaviorSection = screen
      .getByRole('heading', { level: 2, name: 'Session behavior' })
      .closest('section');
    if (!sessionBehaviorSection) throw new Error('Session behavior section not found');
    expect(
      within(sessionBehaviorSection).getByRole('combobox', { name: 'Default factory for Test User' }),
    ).toHaveTextContent('Primary Factory');

    const dangerZoneSection = screen.getByRole('heading', { level: 2, name: 'Danger zone' }).closest('section');
    if (!dangerZoneSection) throw new Error('Danger zone section not found');
    expect(dangerZoneSection).toHaveTextContent(
      'Slack messages from Test User will no longer start or continue Factory sessions.',
    );

    expect(screen.getAllByRole('heading', { level: 2 }).map(heading => heading.textContent)).toEqual([
      'Connection',
      'Session behavior',
      'Danger zone',
    ]);
  });

  it('given multiple linked accounts, when rendered, then it keeps every account configurable', async () => {
    mockAccounts([
      slackLink,
      {
        ...slackLink,
        externalTeamId: 'T00000002',
        externalUserId: 'U00000002',
        externalTeamName: 'Example Workspace 2',
        externalUserName: 'Test User 2',
        defaultFactoryProjectId: 'fp-2',
      },
    ]);

    renderPage();

    expect(await screen.findByRole('combobox', { name: 'Default factory for Test User' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Default factory for Test User 2' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Disconnect Test User' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Disconnect Test User 2' })).toBeInTheDocument();
  });

  it('given no linked account, when rendered, then it offers Slack authentication', async () => {
    mockAccounts([]);

    renderPage();

    expect(await screen.findByText('Not connected')).toBeInTheDocument();
    const slackRow = screen.getByRole('button', { name: /Slack.*Not connected.*Connect Slack/ });
    expect(slackRow).toBeEnabled();
    expect(slackRow).toHaveTextContent(/Slack.*Not connected.*Connect Slack/);
  });

  it('given a linked account, when disconnected, then it sends the sender key and returns to the connect state', async () => {
    let listCalls = 0;
    let deleteBody: unknown;
    server.use(
      http.get(`${TEST_BASE_URL}/web/channel-accounts`, () => {
        listCalls += 1;
        return HttpResponse.json({ accounts: listCalls === 1 ? [slackLink] : [], canConnect: true });
      }),
      http.delete(`${TEST_BASE_URL}/web/channel-accounts`, async ({ request }) => {
        deleteBody = await request.json();
        return HttpResponse.json({ deleted: true });
      }),
    );
    renderPage();
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Disconnect Test User' }));

    await waitFor(() =>
      expect(deleteBody).toEqual({
        platform: 'slack',
        externalTeamId: 'T00000001',
        externalUserId: 'U00000001',
      }),
    );
    expect(await screen.findByRole('button', { name: /Slack.*Not connected.*Connect Slack/ })).toBeEnabled();
  });

  it('given a disconnect that fails, when retried, then the account stays configurable', async () => {
    mockAccounts([slackLink]);
    server.use(
      http.delete(`${TEST_BASE_URL}/web/channel-accounts`, () => HttpResponse.json({ error: 'nope' }, { status: 500 })),
    );
    renderPage();
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Disconnect Test User' }));

    expect(await screen.findByRole('button', { name: 'Disconnect Test User' })).toBeInTheDocument();
    expect(screen.getByText('Example Workspace')).toBeInTheDocument();
  });

  it('given a linked account, when its default factory changes, then the sender routing is updated', async () => {
    let patchBody: unknown;
    server.use(
      http.get(`${TEST_BASE_URL}/web/channel-accounts`, () =>
        HttpResponse.json({ accounts: [slackLink], canConnect: true }),
      ),
      http.patch(`${TEST_BASE_URL}/web/channel-accounts/default-factory`, async ({ request }) => {
        patchBody = await request.json();
        return HttpResponse.json({ updated: true });
      }),
    );
    renderPage();
    const user = userEvent.setup();

    await user.click(await screen.findByRole('combobox', { name: 'Default factory for Test User' }));
    await user.click(await screen.findByRole('option', { name: 'Secondary Factory' }));

    await waitFor(() =>
      expect(patchBody).toEqual({
        platform: 'slack',
        externalTeamId: 'T00000001',
        externalUserId: 'U00000001',
        factoryProjectId: 'fp-2',
      }),
    );
  });
});
