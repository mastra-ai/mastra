import type { BoardCatalogResponse, IntakeRouteListResponse } from '@mastra/client-js';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';

import { server } from '../../../../e2e/ui/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '../../../../e2e/ui/render';
import { FactoryLayout } from '../../domains/workspaces/components/FactoryLayout';
import { NewBoardPage } from '../NewBoardPage';

const PROJECT = `${TEST_BASE_URL}/web/factory/projects/factory-1`;

function renderNewBoard() {
  server.use(
    http.get(`${TEST_BASE_URL}/web/factory/projects`, () =>
      HttpResponse.json({ projects: [{ id: 'factory-1', name: 'Factory', repositories: [] }] }),
    ),
    http.get(`${PROJECT}/intake-routes`, () =>
      HttpResponse.json({ intakeRoutes: [], canEdit: true } satisfies IntakeRouteListResponse),
    ),
    http.get(`${PROJECT}/boards`, () => HttpResponse.json({ boards: [] } satisfies BoardCatalogResponse)),
  );
  return renderWithProviders(
    <MemoryRouter initialEntries={['/factories/factory-1/new-board']}>
      <Routes>
        <Route path="/factories/:factoryId" element={<FactoryLayout />}>
          <Route path="new-board" element={<NewBoardPage />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe('NewBoardPage', () => {
  describe('when Factory cannot be reached on create', () => {
    it('keeps the form and says the board was not created', async () => {
      const user = userEvent.setup();
      renderNewBoard();
      server.use(http.post(`${PROJECT}/boards`, () => HttpResponse.error()));

      await user.type(await screen.findByLabelText('Board name'), 'Ops');
      await user.click(screen.getByRole('button', { name: 'Create board' }));

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('The board was not created');
      expect(alert).toHaveTextContent('Factory could not be reached.');
      expect(screen.getByLabelText('Board name')).toHaveValue('Ops');
    });
  });
});
