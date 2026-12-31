import { expect, test } from '@playwright/test';
import type { Locator } from '@playwright/test';
import { http, HttpResponse } from 'msw';

import type { FactoryUserSession } from '../src/ui/domains/workspaces/services/user-sessions';
import { listedRepository } from './ui/factory-projects';
import { server } from './ui/msw-server';

const session = (index: number, branch: string, title: string, owner?: FactoryUserSession['owner']) =>
  ({
    id: `row-${index}`,
    sessionId: `session-${index}`,
    projectRepositoryId: 'repo-1',
    orgId: 'org-1',
    userId: owner?.id ?? 'user-1',
    owner,
    visibility: 'org',
    branch,
    title,
    baseBranch: 'main',
    sandboxId: null,
    sandboxWorkdir: null,
    materializedAt: null,
    createdAt: '2026-10-22T00:00:00.000Z',
    updatedAt: '2026-10-22T00:00:00.000Z',
  }) satisfies FactoryUserSession;

const sessions: FactoryUserSession[] = [
  session(0, 'user/owned', 'Owned session', { id: 'user-2', name: 'Grace Hopper' }),
];

const verticalCenter = async (locator: Locator) => {
  const box = await locator.boundingBox();
  if (!box) throw new Error('not rendered');
  return box.y + box.height / 2;
};

// A layout check jsdom cannot make: the owner's avatar must sit on the title's line, centered on it the way the
// row's icons are, rather than at the top of the two-line row.
test.describe('Factory session owner avatar', () => {
  test.beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
  test.afterAll(() => server.close());
  test.afterEach(() => server.resetHandlers());

  test.beforeEach(async ({ context, baseURL }) => {
    server.use(
      http.get('*/auth/me', () => HttpResponse.json({ authenticated: true, authEnabled: false })),
      http.get('*/web/factory/projects', () =>
        HttpResponse.json({
          projects: [
            {
              id: 'fp-1',
              name: 'Owners',
              repositories: [listedRepository('repo-1', 'mastra-ai/mastra', { branch: 'main' })],
            },
          ],
        }),
      ),
      http.get('*/web/factory/projects/fp-1/sessions', () => HttpResponse.json({ sessions })),
      http.get('*/web/factory/projects/fp-1/feed-events', () => new HttpResponse(null, { status: 404 })),
      http.get('*/web/config/providers/mastra/credits', () => new HttpResponse(null, { status: 404 })),
      http.get('*/web/factory/projects/fp-1/work-items', () => HttpResponse.json({ workItems: [] })),
      http.get('*/web/intake/config', () => HttpResponse.json({ config: {} })),
      http.get('*/web/intake/bindings', () => HttpResponse.json({ bindings: [] })),
      http.get('*/web/linear/status', () => HttpResponse.json({ enabled: false, connected: false })),
      http.get('*/api/agent-controller/code/sessions/fp-1/permissions', () => HttpResponse.json({ permissions: [] })),
    );
    await context.route(
      url => url.origin === baseURL && /^\/(web|auth|api)\//.test(url.pathname),
      async route => {
        const request = route.request();
        const response = await fetch(request.url(), { method: request.method() });
        await route.fulfill({
          status: response.status,
          headers: Object.fromEntries(response.headers),
          body: await response.text(),
        });
      },
    );
  });

  test('centers the avatar on the title line', async ({ page }) => {
    await page.goto('/factories/fp-1/work');

    const owned = page.getByRole('link', { name: 'Owned session' });
    const avatar = owned.locator('[data-source="user"] [data-slot="avatar"]');
    await expect(avatar).toBeVisible();
    const ownedTitle = owned.getByText('Owned session', { exact: true });
    expect(Math.abs((await verticalCenter(avatar)) - (await verticalCenter(ownedTitle)))).toBeLessThanOrEqual(0.5);
  });
});
