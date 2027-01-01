import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { useState } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';

import { IntegrationToolsSection } from '../integration-tools-section';
import { composioProvider, composioToolkits, composioTools } from './fixtures/composio';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

/** Keeps the picked tools, like the agent editor's form does. */
function AgentTools() {
  const [selected, setSelected] = useState<Record<string, { description?: string }>>({});
  return (
    <IntegrationToolsSection
      selectedToolIds={selected}
      onSubmitTools={(_providerId, tools) =>
        setSelected(Object.fromEntries([...tools].map(([id, description]) => [id, { description }])))
      }
    />
  );
}

const openComposio = async () => {
  renderWithProviders(<AgentTools />);
  fireEvent.click(await screen.findByText('Composio'));
  return screen.findByRole('dialog', { name: 'Composio' });
};

describe('IntegrationToolsSection', () => {
  beforeEach(() => {
    server.use(
      http.get(`${TEST_BASE_URL}/api/tool-providers`, () => HttpResponse.json(composioProvider)),
      http.get(`${TEST_BASE_URL}/api/tool-providers/composio/toolkits`, () => HttpResponse.json(composioToolkits)),
      http.get(`${TEST_BASE_URL}/api/tool-providers/composio/tools`, () => HttpResponse.json(composioTools)),
    );
  });

  describe('when tools are picked and added', () => {
    it('gives the agent the picked tools', async () => {
      const panel = await openComposio();

      fireEvent.click(await within(panel).findByText('Create an issue'));
      fireEvent.click(within(panel).getByRole('button', { name: 'Add 1 tool' }));

      expect(await screen.findByText('1 tool')).not.toBeNull();
    });
  });

  describe('when the panel is closed without adding', () => {
    it('leaves the agent without the picked tools', async () => {
      const panel = await openComposio();

      fireEvent.click(await within(panel).findByText('Create an issue'));
      fireEvent.click(within(panel).getByRole('button', { name: 'Close' }));

      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(screen.queryByText('1 tool')).toBeNull();
    });
  });
});
