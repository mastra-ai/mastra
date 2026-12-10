import { screen, waitFor } from '@testing-library/react';
import { delay, http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';

import Tools from '..';
import { authDisabled } from '@/domains/mcps/components/__tests__/fixtures/mcp-servers';
import { refundUserTool } from '@/domains/tools/components/__tests__/fixtures/refund-tool';
import { agentsWithRefundUser } from '@/domains/tools/components/__tests__/fixtures/tool-agents';
import { TestLinkProvider } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

describe('Tools page', () => {
  describe('when the tools arrive before the agents', () => {
    it('keeps the loading rows until the agent counts are known', async () => {
      let sendAgents = () => {};
      const agentsSent = new Promise<void>(resolve => {
        sendAgents = resolve;
      });
      server.use(
        http.get(`${TEST_BASE_URL}/api/auth/capabilities`, () => HttpResponse.json(authDisabled)),
        http.get(`${TEST_BASE_URL}/api/tools`, () => HttpResponse.json({ refundUser: refundUserTool })),
        http.get(`${TEST_BASE_URL}/api/agents`, async () => {
          await agentsSent;
          return HttpResponse.json(agentsWithRefundUser);
        }),
      );
      const { queryClient } = renderWithProviders(
        <TestLinkProvider>
          <Tools />
        </TestLinkProvider>,
        { router: { initialEntries: ['/tools'] } },
      );

      await waitFor(() =>
        expect(
          queryClient
            .getQueryCache()
            .getAll()
            .some(query => query.queryKey[0] === 'tools' && query.state.data),
        ).toBe(true),
      );
      await delay(50);
      expect(screen.getByRole('status', { name: 'Loading tools' })).not.toBeNull();
      expect(screen.getByText('Description')).not.toBeNull();
      expect(screen.queryByRole('link', { name: /refundUser/ })).toBeNull();

      sendAgents();
      const row = await screen.findByRole('link', { name: /refundUser/ });
      expect(row.textContent).toMatch(/2$/);
      expect(screen.queryByRole('status', { name: 'Loading tools' })).toBeNull();
    });
  });
});
