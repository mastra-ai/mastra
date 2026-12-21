import { screen } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import { Processor } from '../index';
import { workflowProcessor } from './fixtures/processor';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

const renderProcessorWithCachedWorkflow = () => {
  const view = renderWithProviders(
    <Routes>
      <Route path="/processors/:processorId" element={<Processor />} />
      <Route path="/workflows/:workflowId/graph" element={<p>Workflow graph</p>} />
    </Routes>,
    { router: { initialEntries: [`/processors/${workflowProcessor.id}`] } },
  );
  view.queryClient.setQueryData(['processor', workflowProcessor.id], workflowProcessor);
  return view;
};

describe('Processor page', () => {
  describe('when a cached workflow processor fails to refetch', () => {
    it.each([
      ['shows the expired session instead of redirecting to the workflow', 'Unauthorized', 401, 'Session Expired'],
      ['shows the permission error instead of redirecting to the workflow', 'Forbidden', 403, 'Permission Denied'],
    ] as const)('%s', async (_title, error, status, input) => {
      server.use(
        http.get(`${TEST_BASE_URL}/api/processors/${workflowProcessor.id}`, () =>
          HttpResponse.json({ error }, { status }),
        ),
      );
      renderProcessorWithCachedWorkflow();

      expect(await screen.findByText(input)).not.toBeNull();
      expect(screen.queryByText('Workflow graph')).toBeNull();
    });
  });

  describe('when the processor is a workflow', () => {
    it('opens the workflow graph', async () => {
      server.use(
        http.get(`${TEST_BASE_URL}/api/processors/${workflowProcessor.id}`, () => HttpResponse.json(workflowProcessor)),
      );
      renderWithProviders(
        <Routes>
          <Route path="/processors/:processorId" element={<Processor />} />
          <Route path="/workflows/:workflowId/graph" element={<p>Workflow graph</p>} />
        </Routes>,
        { router: { initialEntries: [`/processors/${workflowProcessor.id}`] } },
      );

      expect(await screen.findByText('Workflow graph')).not.toBeNull();
    });
  });
});
