import type {
  GetAgentResponse,
  GetProcessorResponse,
  GetScorersResponse,
  GetToolResponse,
  GetWorkflowResponse,
} from '@mastra/client-js';
import { LinkComponentProvider } from '@mastra/playground-ui/lib/framework';
import { MastraReactProvider } from '@mastra/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it } from 'vitest';

import { NavigationCommand } from '../navigation-command';
import { noMcpServers } from '@/components/ui/__tests__/fixtures/nav-more';
import { adminSidebarCapabilities } from '@/components/ui/__tests__/fixtures/sidebar-permissions';
import { RoleImpersonationProvider } from '@/domains/auth/context/role-impersonation-context';
import { server } from '@/test/msw-server';

const BASE_URL = 'http://localhost:4111';

const noAgents: Record<string, GetAgentResponse> = {};
const noWorkflows: Record<string, GetWorkflowResponse> = {};
const noTools: Record<string, GetToolResponse> = {};
const noProcessors: Record<string, GetProcessorResponse> = {};
const noScorers: GetScorersResponse = {};

const paths = {
  agentLink: (id: string) => `/agents/${id}`,
  workflowLink: (id: string) => `/workflows/${id}`,
  toolLink: (id: string) => `/tools/${id}`,
  processorLink: (id: string) => `/processors/${id}`,
  mcpServerLink: (id: string) => `/mcps/${id}`,
  scorerLink: (id: string) => `/scorers/${id}`,
} as never;

function renderCommand() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MastraReactProvider baseUrl={BASE_URL}>
      <QueryClientProvider client={queryClient}>
        <RoleImpersonationProvider>
          <LinkComponentProvider Link={'a' as never} navigate={() => {}} paths={paths}>
            <MemoryRouter>
              <NavigationCommand />
            </MemoryRouter>
          </LinkComponentProvider>
        </RoleImpersonationProvider>
      </QueryClientProvider>
    </MastraReactProvider>,
  );
}

/** ⌘K toggles the search, whose open state outlives a test: press it only while it is closed. */
async function openCommand() {
  if (!screen.queryByRole('dialog')) fireEvent.keyDown(document, { key: 'k', metaKey: true });
  return screen.findByRole('dialog');
}

beforeEach(() => {
  server.use(
    http.get(`${BASE_URL}/api/auth/capabilities`, () => HttpResponse.json(adminSidebarCapabilities)),
    http.get(`${BASE_URL}/api/agents`, () => HttpResponse.json(noAgents)),
    http.get(`${BASE_URL}/api/workflows`, () => HttpResponse.json(noWorkflows)),
    http.get(`${BASE_URL}/api/tools`, () => HttpResponse.json(noTools)),
    http.get(`${BASE_URL}/api/processors`, () => HttpResponse.json(noProcessors)),
    http.get(`${BASE_URL}/api/scores/scorers`, () => HttpResponse.json(noScorers)),
    http.get(`${BASE_URL}/api/mcp/v0/servers`, () => HttpResponse.json(noMcpServers)),
  );
});

describe('Studio search', () => {
  it('gives every row its own value, so one row is selected at a time', async () => {
    renderCommand();
    const dialog = await openCommand();
    await within(dialog).findByRole('option', { name: /Traces/ });

    const values = within(dialog)
      .getAllByRole('option')
      .map(option => option.getAttribute('data-value'));
    expect(new Set(values).size).toBe(values.length);
  });

  it('lists each observability page once, found by what it shows', async () => {
    renderCommand();
    const dialog = await openCommand();
    await within(dialog).findByRole('option', { name: /Traces/ });

    fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: 'telemetry' } });

    await waitFor(
      () => {
        const options = within(dialog).getAllByRole('option');
        expect(options).toHaveLength(1);
        expect(options[0].textContent).toContain('Traces');
        expect(options[0].getAttribute('aria-selected')).toBe('true');
      },
      { timeout: 5000 },
    );
  });
});
