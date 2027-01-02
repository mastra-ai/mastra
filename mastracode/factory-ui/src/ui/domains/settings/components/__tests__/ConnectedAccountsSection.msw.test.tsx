import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';

import { server } from '../../../../../../e2e/ui/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '../../../../../../e2e/ui/render';
import type { ConnectedChannelAccount } from '../../services/channelAccounts';
import { ConnectedAccountsSection } from '../ConnectedAccountsSection';

const slackLink: ConnectedChannelAccount = {
  platform: 'slack',
  externalTeamId: 'T00000001',
  externalUserId: 'U00000001',
  externalTeamName: 'Example Workspace',
  externalUserName: 'Test User',
  linkedAt: '2026-01-15T12:00:00.000Z',
};

function mockAccounts(accounts: ConnectedChannelAccount[], canConnect = false) {
  server.use(http.get(`${TEST_BASE_URL}/web/channel-accounts`, () => HttpResponse.json({ accounts, canConnect })));
}

function mockFailedLoad() {
  server.use(
    http.get(`${TEST_BASE_URL}/web/channel-accounts`, () =>
      HttpResponse.json({ error: 'Accounts unavailable' }, { status: 503 }),
    ),
  );
}

function renderSection() {
  return renderWithProviders(
    <MemoryRouter initialEntries={['/factories/fp-1/settings/connections']}>
      <Routes>
        <Route path="/factories/:factoryId/settings/connections" element={<ConnectedAccountsSection />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('ConnectedAccountsSection', () => {
  it('given the server reports the Slack integration is not registered, when rendered, then it states the fact without naming env vars', async () => {
    server.use(
      http.get(`${TEST_BASE_URL}/web/channel-accounts`, () =>
        HttpResponse.json({ accounts: [], canConnect: false, reason: 'not_registered' }),
      ),
    );

    renderSection();

    expect(await screen.findByText(/Slack is not set up for this factory/)).toBeInTheDocument();
    expect(screen.queryByText(/SLACK_APP_SIGNING_SECRET/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Connect/ })).not.toBeInTheDocument();
  });

  it('given Slack is not set up, when rendered, then it links to the guide for creating a Slack app', async () => {
    server.use(
      http.get(`${TEST_BASE_URL}/web/channel-accounts`, () =>
        HttpResponse.json({ accounts: [], canConnect: false, reason: 'not_registered' }),
      ),
    );

    renderSection();

    const link = await screen.findByRole('link', { name: /Set up Slack/ });
    expect(link).toHaveAttribute('href', 'https://factory.mastra.ai/configure/slack#create-your-own-slack-app');
    expect(link).toHaveAttribute('target', '_blank');
  });

  it('given an old server with no channel route, when rendered, then it shows the not-configured card instead of a parse error', async () => {
    server.use(
      http.get(`${TEST_BASE_URL}/web/channel-accounts`, () =>
        HttpResponse.html('<!doctype html><html><body>app shell</body></html>'),
      ),
    );

    renderSection();

    expect(await screen.findByText(/Slack is not set up for this factory/)).toBeInTheDocument();
    expect(screen.queryByText(/^Missing required environment variables/)).not.toBeInTheDocument();
    expect(screen.queryByText(/is not valid JSON/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Connect/ })).not.toBeInTheDocument();
  });

  it('given a linked Slack account, when rendered, then it shows the account identity with a configure link', async () => {
    mockAccounts([slackLink], true);

    renderSection();

    const workspace = await screen.findByText('Example Workspace');
    expect(workspace.closest('[data-slot="metadata"]')).toHaveTextContent('Test User');
    expect(screen.getByRole('link', { name: 'Configure Slack' })).toHaveAttribute(
      'href',
      '/factories/fp-1/settings/connections/slack',
    );
    expect(screen.queryByRole('button', { name: /Connect/ })).not.toBeInTheDocument();
  });

  it('given multiple linked Slack accounts, when rendered, then it shows each identity once and one configure link', async () => {
    mockAccounts([
      slackLink,
      { ...slackLink, externalTeamId: 'T00000002', externalUserId: 'U00000002', externalTeamName: 'Other Workspace' },
    ]);

    renderSection();

    expect((await screen.findByText('Example Workspace')).closest('[data-slot="metadata"]')).toHaveTextContent(
      'Test User',
    );
    expect(screen.getByText('Other Workspace').closest('[data-slot="metadata"]')).toHaveTextContent('Test User');
    expect(screen.getAllByText('Test User')).toHaveLength(2);
    expect(screen.getAllByRole('link', { name: 'Configure Slack' })).toHaveLength(1);
  });

  it('given no link and OIDC configured, when rendered, then it offers Slack connection', async () => {
    mockAccounts([], true);

    renderSection();

    expect(await screen.findByRole('button', { name: 'Connect Slack' })).toBeEnabled();
  });

  describe('given a factory on Discord', () => {
    const mockDiscord = (accounts: ConnectedChannelAccount[]) =>
      server.use(
        http.get(`${TEST_BASE_URL}/web/channel-accounts`, () =>
          HttpResponse.json({ platform: 'discord', accounts, canConnect: true }),
        ),
      );

    it('offers Discord and no Slack, even with an old Slack link', async () => {
      mockDiscord([slackLink]);

      renderSection();

      expect(await screen.findByRole('button', { name: 'Connect Discord' })).toBeEnabled();
      expect(screen.queryByText(/Slack|Example Workspace/)).not.toBeInTheDocument();
    });

    it('shows a linked account by name, with no workspace', async () => {
      mockDiscord([
        {
          platform: 'discord',
          externalTeamId: 'discord',
          externalUserId: '101',
          externalUserName: 'Ada',
          linkedAt: '',
        },
      ]);

      renderSection();

      const account = await screen.findByText('Ada');
      expect(account.closest('[data-slot="metadata"]')).toHaveTextContent(/^Ada$/);
      expect(screen.getByRole('link', { name: 'Configure Discord' })).toHaveAttribute(
        'href',
        '/factories/fp-1/settings/connections/discord',
      );
    });

    it('still names Discord when a later load fails', async () => {
      mockDiscord([]);
      const { client } = renderSection();
      await screen.findByRole('button', { name: 'Connect Discord' });

      mockFailedLoad();
      await client.invalidateQueries();

      expect(await screen.findByText('Accounts unavailable')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
      expect(screen.getByText('Discord')).toBeInTheDocument();
      expect(screen.queryByText('Slack')).not.toBeInTheDocument();
    });
  });

  it('given the first load fails, when rendered, then it names no platform and retries', async () => {
    mockFailedLoad();
    renderSection();

    expect(await screen.findByText('Accounts unavailable')).toBeInTheDocument();
    expect(screen.getByText('Chat')).toBeInTheDocument();
    expect(screen.queryByText(/Slack|Discord/)).not.toBeInTheDocument();

    mockAccounts([], true);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByRole('button', { name: 'Connect Slack' })).toBeEnabled();
  });

  it('given no link and no OIDC config, when rendered, then the connect action is unavailable', async () => {
    mockAccounts([]);

    renderSection();

    expect(await screen.findByText('Slack sign-in is not configured on this server.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect Slack' })).toBeDisabled();
  });
});
