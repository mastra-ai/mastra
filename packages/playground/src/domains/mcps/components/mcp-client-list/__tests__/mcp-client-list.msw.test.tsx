import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { useForm } from 'react-hook-form';
import { beforeEach, describe, expect, it } from 'vitest';

import { MCPClientList } from '../mcp-client-list';
import { noMcpServers } from './fixtures/mcp-servers';
import type { AgentFormValues } from '@/domains/agents/components/agent-edit-page/utils/form-validation';
import { AgentEditFormProvider } from '@/domains/agents/context/agent-edit-form-context';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

function AgentEditor() {
  const form = useForm<AgentFormValues>({ defaultValues: { name: 'Support agent' } });
  return (
    <AgentEditFormProvider form={form} mode="create" isSubmitting={false} handlePublish={async () => {}}>
      <MCPClientList />
    </AgentEditFormProvider>
  );
}

const createDocsClient = async () => {
  renderWithProviders(<AgentEditor />);
  fireEvent.click(screen.getAllByRole('button', { name: 'Add MCP client' })[0]);
  const panel = await screen.findByRole('dialog', { name: 'Create a new MCP Client' });
  fireEvent.change(within(panel).getByPlaceholderText('My MCP Client'), { target: { value: 'Docs' } });
  fireEvent.change(within(panel).getByPlaceholderText('http://localhost:4111/api/mcp/server/mcp'), {
    target: { value: 'https://docs.example.com/mcp' },
  });
  fireEvent.click(within(panel).getByRole('button', { name: 'Create MCP Client' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
};

describe('MCPClientList', () => {
  beforeEach(() => {
    server.use(http.get(`${TEST_BASE_URL}/api/mcp/v0/servers`, () => HttpResponse.json(noMcpServers)));
  });

  describe('when a client is created', () => {
    it("adds it to the agent's MCP clients", async () => {
      await createDocsClient();

      expect(screen.getByText('Docs')).not.toBeNull();
      expect(screen.queryByText('No MCP clients configured yet.')).toBeNull();
    });
  });

  describe('when a client of the agent is opened', () => {
    it('shows its connection details', async () => {
      await createDocsClient();
      fireEvent.click(screen.getByText('Docs'));

      const panel = await screen.findByRole('dialog', { name: 'Docs' });

      expect(within(panel).getByDisplayValue('https://docs.example.com/mcp')).not.toBeNull();
    });
  });
});
