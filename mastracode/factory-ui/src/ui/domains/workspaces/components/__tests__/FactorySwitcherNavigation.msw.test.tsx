import { SidebarProvider } from '@mastra/playground-ui/components/Sidebar';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { beforeEach, describe, expect, it } from 'vitest';

import { server } from '../../../../../../e2e/ui/msw-server';
import { TEST_BASE_URL, renderWithProviders } from '../../../../../../e2e/ui/render';
import { FactorySwitcher } from '../FactorySwitcher';
import { factorySwitcherProjects } from './fixtures/factorySwitcher';

beforeEach(() => {
  server.use(
    http.get(`${TEST_BASE_URL}/web/factory/projects`, () => HttpResponse.json({ projects: factorySwitcherProjects })),
  );
});

function renderFactorySwitcher(initialEntry: string) {
  const router = createMemoryRouter(
    [
      {
        path: '/factories/:factoryId/*',
        element: (
          <SidebarProvider storageKey="factory-switcher-navigation" mobileBreakpoint={768}>
            <FactorySwitcher />
          </SidebarProvider>
        ),
      },
    ],
    { initialEntries: [initialEntry] },
  );
  renderWithProviders(<RouterProvider router={router} />);
  return {
    currentLocation: () => {
      const { pathname, search, hash } = router.state.location;
      return `${pathname}${search}${hash}`;
    },
  };
}

async function switchToNextFactory(expectedLocation: string) {
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Select factory' }));
  const link = await screen.findByRole('menuitem', { name: 'Next Factory' });
  expect(link).toHaveAttribute('href', expectedLocation);
  await user.click(link);
}

describe('Factory switch navigation', () => {
  describe('when only one factory is available', () => {
    it('shows the factory name without a selector', async () => {
      server.use(
        http.get(`${TEST_BASE_URL}/web/factory/projects`, () =>
          HttpResponse.json({ projects: [factorySwitcherProjects[0]] }),
        ),
      );

      renderFactorySwitcher('/factories/factory-current/work');

      expect(await screen.findByText('Current Factory')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Select factory' })).not.toBeInTheDocument();
    });
  });

  describe('when switching from a factory board tab', () => {
    it.each([
      {
        tab: 'work',
        initialEntry:
          '/factories/factory-current/work?teammate=factory%3Auser-a&author=github%3Aoctocat&label=bug#done',
        expectedLocation: '/factories/factory-next/work#done',
      },
    ])('keeps the $tab location without the previous Factory filters', async ({ initialEntry, expectedLocation }) => {
      const { currentLocation } = renderFactorySwitcher(initialEntry);

      await switchToNextFactory(expectedLocation);

      expect(currentLocation()).toBe(expectedLocation);
    });
  });

  describe('when switching from a factory-scoped session', () => {
    it.each([
      {
        session: 'review',
        initialEntry:
          '/factories/factory-current/workspaces/review-session/threads/review-thread?resourceId=review#messages',
      },
      {
        session: 'user',
        initialEntry: '/factories/factory-current/user/threads/user-thread?resourceId=user#messages',
      },
    ])('opens the destination board landing from a $session session', async ({ initialEntry }) => {
      const { currentLocation } = renderFactorySwitcher(initialEntry);

      await switchToNextFactory('/factories/factory-next');

      expect(currentLocation()).toBe('/factories/factory-next');
    });
  });
});
