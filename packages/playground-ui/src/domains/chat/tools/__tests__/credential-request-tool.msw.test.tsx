// @vitest-environment jsdom
import type { VaultCredentialRequestResponse } from '@mastra/client-js';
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
const URL = `${BASE_URL}/api/vault/requests/req-1`;
const SECRET = 'hunter2-secret';

const pending: VaultCredentialRequestResponse = {
  id: 'req-1',
  agentId: 'support-agent',
  label: 'Acme login',
  reason: 'To read your invoices',
  hosts: ['api.acme.com', 'login.acme.com'],
  fields: [
    { name: 'username', label: 'Username', secret: false },
    { name: 'password', label: 'Password', secret: true },
  ],
  status: 'pending',
  createdAt: '2026-12-21T00:00:00.000Z',
  expiresAt: '2026-12-21T00:10:00.000Z',
};

function renderCard() {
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
                      suspendPayload: { type: 'vault_credential_request', requestId: 'req-1' },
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

  it('posts the values to Vault for the chosen hosts and resumes with only the request id', async () => {
    let body: unknown;
    server.use(
      http.get(URL, () => HttpResponse.json(pending)),
      http.post(`${URL}/submit`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ ...pending, status: 'fulfilled', grantId: 'grant-1' });
      }),
    );
    const { approveToolcall, queryClient } = renderCard();
    await fillIn();
    expect(screen.getByLabelText('Password').getAttribute('type')).toBe('password');
    fireEvent.click(screen.getByRole('checkbox', { name: 'login.acme.com' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save and continue' }));

    await waitFor(() => expect(approveToolcall).toHaveBeenCalledTimes(1));
    expect(approveToolcall).toHaveBeenCalledWith('call-1', { requestId: 'req-1' });
    expect(body).toEqual({ values: { username: 'ada', password: SECRET }, hosts: ['api.acme.com'] });
    await waitFor(() => expect(cachedState(queryClient)).not.toContain(SECRET));
  });

  it('needs every field and at least one host', async () => {
    server.use(http.get(URL, () => HttpResponse.json(pending)));
    renderCard();
    const save = await screen.findByRole<HTMLButtonElement>('button', { name: 'Save and continue' });
    expect(save.disabled).toBe(true);
    await fillIn();
    expect(save.disabled).toBe(false);
    for (const host of pending.hosts) fireEvent.click(screen.getByRole('checkbox', { name: host }));
    expect(save.disabled).toBe(true);
  });

  it('names a single host without asking the user to choose, and saves for it', async () => {
    let body: unknown;
    const single = { ...pending, hosts: ['api.acme.com'] };
    server.use(
      http.get(URL, () => HttpResponse.json(single)),
      http.post(`${URL}/submit`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ ...single, status: 'fulfilled', grantId: 'grant-1' });
      }),
    );
    renderCard();
    await fillIn();
    expect(screen.getByText('api.acme.com')).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save and continue' }));
    await waitFor(() =>
      expect(body).toEqual({ values: { username: 'ada', password: SECRET }, hosts: ['api.acme.com'] }),
    );
  });

  it('declines and resumes', async () => {
    server.use(
      http.get(URL, () => HttpResponse.json(pending)),
      http.post(`${URL}/decline`, () => HttpResponse.json({ ...pending, status: 'declined' })),
    );
    const { approveToolcall } = renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(approveToolcall).toHaveBeenCalledWith('call-1', { requestId: 'req-1' }));
  });

  it('keeps the form and does not resume when the save is refused', async () => {
    server.use(
      http.get(URL, () => HttpResponse.json(pending)),
      http.post(`${URL}/submit`, () => HttpResponse.json({ error: 'Invalid host' }, { status: 400 })),
    );
    const { approveToolcall, queryClient } = renderCard();
    await fillIn();
    fireEvent.click(screen.getByRole('button', { name: 'Save and continue' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('Password').value).toBe(SECRET);
    expect(approveToolcall).not.toHaveBeenCalled();
    await waitFor(() => expect(cachedState(queryClient)).not.toContain(SECRET));
  });

  it('lets the user continue when the request has expired', async () => {
    server.use(http.get(URL, () => HttpResponse.json({ ...pending, status: 'expired' })));
    const { approveToolcall } = renderCard();
    const button = await screen.findByRole('button', { name: 'Continue without it' });
    expect(approveToolcall).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(approveToolcall).toHaveBeenCalledWith('call-1', { requestId: 'req-1' });
  });

  it('shows why the request could not be read and lets the user continue', async () => {
    server.use(http.get(URL, () => HttpResponse.json({ error: 'Credential request not found' }, { status: 404 })));
    const { approveToolcall } = renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Continue without it' }));
    expect(approveToolcall).toHaveBeenCalledWith('call-1', { requestId: 'req-1' });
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
