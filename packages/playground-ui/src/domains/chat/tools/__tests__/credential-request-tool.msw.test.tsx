// @vitest-environment jsdom
import type { SubmitVaultCredentialRequestResponse } from '@mastra/client-js';
import { MastraReactProvider } from '@mastra/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RecordedToolCard } from '../recorded-tool-card';
import { ToolCard } from '../tool-card';
import { ToolCallProvider } from '@/domains/chat/context/tool-call-context';
import { TooltipProvider } from '@/ds/components/Tooltip';
import { server } from '@/test/msw-server';

const BASE_URL = 'http://localhost:4111';
const URL = `${BASE_URL}/api/vault/requests/submit`;
const SECRET = 'hunter2-secret';

const pending = {
  type: 'vault_credential_request',
  ticket: 'ticket-1',
  agentId: 'support-agent',
  label: 'Acme login',
  reason: 'To read your invoices',
  hosts: ['api.acme.com', 'login.acme.com'],
  fields: [
    { name: 'username', label: 'Username', secret: false },
    { name: 'password', label: 'Password', secret: true },
  ],
  expiresAt: '2026-12-21T00:10:00.000Z',
};

const saved: SubmitVaultCredentialRequestResponse = { grantId: 'grant-1', hosts: ['api.acme.com'] };

function renderCard(suspendPayload = pending) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const approveToolcall = vi.fn<(toolCallId: string, resumeData?: unknown) => void>();
  const tree = (isRunning: boolean) => (
    <MastraReactProvider baseUrl={BASE_URL}>
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <TooltipProvider>
            <ToolCallProvider
              approveToolcall={approveToolcall}
              declineToolcall={vi.fn()}
              approveToolcallGenerate={vi.fn()}
              declineToolcallGenerate={vi.fn()}
              approveNetworkToolcall={vi.fn()}
              declineNetworkToolcall={vi.fn()}
              isRunning={isRunning}
              toolCallApprovals={{}}
              networkToolCallApprovals={{}}
            >
              <ToolCard
                toolName="request_credential"
                toolCallId="call-1"
                input={{ label: 'Acme login' }}
                output={undefined}
                state="input-available"
                metadata={{
                  suspendedTools: {
                    request_credential: {
                      toolCallId: 'call-1',
                      suspendPayload,
                    },
                  },
                }}
              />
            </ToolCallProvider>
          </TooltipProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </MastraReactProvider>
  );
  const view = render(tree(false));
  return { approveToolcall, queryClient, setRunning: (running: boolean) => view.rerender(tree(running)) };
}

const cachedState = (queryClient: QueryClient) =>
  JSON.stringify([
    ...queryClient
      .getMutationCache()
      .getAll()
      .map(m => m.state),
    ...queryClient
      .getQueryCache()
      .getAll()
      .map(q => q.state),
  ]);

async function fillIn() {
  fireEvent.change(await screen.findByLabelText('Username'), { target: { value: 'ada' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: SECRET } });
}

describe('a paused request_credential call', () => {
  beforeEach(() => {
    server.use(http.get(`${BASE_URL}/api/mcp/v0/servers`, () => HttpResponse.json({ servers: [], totalCount: 0 })));
  });

  it('posts the values to Vault for the chosen hosts and resumes with only the ticket', async () => {
    let body: unknown;
    server.use(
      http.post(URL, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json(saved);
      }),
    );
    const { approveToolcall, queryClient } = renderCard();
    await fillIn();
    expect(screen.getByLabelText('Password').getAttribute('type')).toBe('password');
    fireEvent.click(screen.getByRole('checkbox', { name: 'login.acme.com' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save and continue' }));

    await waitFor(() => expect(approveToolcall).toHaveBeenCalledTimes(1));
    expect(approveToolcall).toHaveBeenCalledWith('call-1', { ticket: 'ticket-1' });
    expect(body).toEqual({
      ticket: 'ticket-1',
      values: { username: 'ada', password: SECRET },
      hosts: ['api.acme.com'],
    });
    expect(screen.queryByLabelText('Password')).toBeNull();
    await waitFor(() => expect(cachedState(queryClient)).not.toContain(SECRET));
  });

  it('needs every field and at least one host', async () => {
    renderCard();
    const save = await screen.findByRole<HTMLButtonElement>('button', { name: 'Save and continue' });
    expect(save.disabled).toBe(true);
    await fillIn();
    expect(save.disabled).toBe(false);
    for (const host of pending.hosts) fireEvent.click(screen.getByRole('checkbox', { name: host }));
    expect(save.disabled).toBe(true);
  });

  it('names a single host without asking the user to choose', async () => {
    renderCard({ ...pending, hosts: ['api.acme.com'] });
    expect(await screen.findByText('api.acme.com')).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('declines without sending anything to Vault', async () => {
    const { approveToolcall } = renderCard();
    await fillIn();
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(approveToolcall).toHaveBeenCalledWith('call-1', { ticket: 'ticket-1', declined: true }));
  });

  it('keeps the form and does not resume when the save is refused', async () => {
    server.use(http.post(URL, () => HttpResponse.json({ error: 'Invalid host' }, { status: 400 })));
    const { approveToolcall, queryClient } = renderCard();
    await fillIn();
    fireEvent.click(screen.getByRole('button', { name: 'Save and continue' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('Password').value).toBe(SECRET);
    expect(approveToolcall).not.toHaveBeenCalled();
    await waitFor(() => expect(cachedState(queryClient)).not.toContain(SECRET));
  });

  it('resumes when the request was already answered, e.g. before a reload', async () => {
    server.use(http.post(URL, () => HttpResponse.json({ error: 'already answered' }, { status: 409 })));
    const { approveToolcall } = renderCard();
    await fillIn();
    fireEvent.click(screen.getByRole('button', { name: 'Save and continue' }));
    await waitFor(() => expect(approveToolcall).toHaveBeenCalledWith('call-1', { ticket: 'ticket-1' }));
  });
});

describe('a settled request_credential call', () => {
  const answered = [
    { status: 'fulfilled', text: 'Acme login saved to Vault' },
    { status: 'declined', text: 'Acme login request declined' },
    { status: 'expired', text: 'Acme login request expired' },
  ];

  it.each(answered)('says only how it was answered: $status', async ({ status, text }) => {
    server.use(http.get(`${BASE_URL}/api/mcp/v0/servers`, () => HttpResponse.json({ servers: [], totalCount: 0 })));
    const call = {
      toolName: 'request_credential',
      toolCallId: 'call-1',
      input: { label: 'Acme login', reason: 'Acme rejected the saved key' },
      output: { status, ref: 'grant-1' },
      state: 'output-available',
    };
    render(
      <MastraReactProvider baseUrl={BASE_URL}>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            <TooltipProvider>
              <div data-testid="live">
                <ToolCard {...call} />
              </div>
              <div data-testid="recorded">
                <RecordedToolCard {...call} />
              </div>
            </TooltipProvider>
          </MemoryRouter>
        </QueryClientProvider>
      </MastraReactProvider>,
    );
    expect((await screen.findByTestId('live')).textContent).toBe(text);
    expect(screen.getByTestId('recorded').textContent).toBe(text);
  });
});
