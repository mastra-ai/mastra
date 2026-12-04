import { devices, expect, test } from '@playwright/test';
import type { Locator } from '@playwright/test';
import { http, HttpResponse } from 'msw';

import { listedRepository } from './ui/factory-projects';
import { server } from './ui/msw-server';

// An iPhone user agent is what makes Factory offer the install banner, as it does in iOS Safari.
const iPhone = devices['iPhone 13'];
test.use({ viewport: iPhone.viewport, userAgent: iPhone.userAgent, isMobile: true, hasTouch: true });

const bottomOf = async (locator: Locator) => {
  const box = await locator.boundingBox();
  return box ? Math.round(box.y + box.height) : null;
};
const topOf = async (locator: Locator) => {
  const box = await locator.boundingBox();
  return box ? Math.round(box.y) : null;
};

test.describe('Factory mobile sidebar under the banners', () => {
  test.beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
  test.afterAll(() => server.close());
  test.afterEach(() => server.resetHandlers());

  test.beforeEach(async ({ page, baseURL }) => {
    server.use(
      http.get('*/auth/me', () => HttpResponse.json({ authenticated: true, authEnabled: false })),
      http.get('*/web/status', () =>
        HttpResponse.json({
          problems: [{ code: 'missing-key', title: 'Factory cannot read saved credentials', message: 'Set the key.' }],
        }),
      ),
      http.get('*/web/factory/projects', () =>
        HttpResponse.json({
          projects: [
            { id: 'fp-1', name: 'Factory', repositories: [listedRepository('repo-1', 'acme/app', { branch: 'main' })] },
          ],
        }),
      ),
      http.get('*/web/factory/projects/fp-1/work-items', () => HttpResponse.json({ workItems: [] })),
      http.get('*/web/factory/projects/fp-1/sessions', () => HttpResponse.json({ sessions: [] })),
      http.get('*/web/factory/projects/fp-1/feed-events', () => new HttpResponse(null, { status: 404 })),
      http.get('*/web/intake/config', () =>
        HttpResponse.json({
          config: { github: { enabled: false, sourceIds: null }, linear: { enabled: false, sourceIds: null } },
        }),
      ),
      http.get('*/web/intake/bindings', () => HttpResponse.json({ bindings: [] })),
      http.get('*/web/linear/status', () => HttpResponse.json({ enabled: false, connected: false })),
      http.get('*/api/agent-controller/code/sessions/fp-1/permissions', () => HttpResponse.json({ permissions: [] })),
    );
    await page.route(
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
    await page.goto('/factories/fp-1/work');
  });

  test('opens below both banners and leaves them in view', async ({ page }) => {
    const installBanner = page.getByRole('region', { name: 'Install app' });
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(installBanner).toBeVisible();

    await page.getByRole('button', { name: 'Open navigation menu' }).click();
    const panel = page.locator('[data-sidebar-reveal-layer="panel"]');
    await expect(panel).toBeVisible();

    // The panel scales in from slightly smaller, so wait for it to settle before comparing edges.
    const bannersBottom = await bottomOf(installBanner);
    await expect.poll(() => topOf(panel)).toBe(bannersBottom);
    expect(await topOf(page.getByRole('button', { name: 'Close navigation menu' }))).toBe(bannersBottom);
    await expect(page.getByRole('alert')).toBeInViewport();
    await expect(installBanner).toBeInViewport();
  });

  test('fades the banners while their buttons are out of reach', async ({ page }) => {
    const bannerRow = page.locator('[data-slot="app-shell-banner"]');
    const installBanner = bannerRow.getByRole('region', { name: 'Install app' });
    await expect(bannerRow.getByRole('alert')).toBeVisible();
    await expect(installBanner).toBeVisible();
    await expect(bannerRow).toHaveCSS('opacity', '1');

    await page.getByRole('button', { name: 'Open navigation menu' }).click();
    await expect(bannerRow).toHaveCSS('opacity', '0.5');

    await page.getByRole('button', { name: 'Close navigation menu' }).click();
    await expect(bannerRow).toHaveCSS('opacity', '1');
    await installBanner.getByRole('button', { name: 'Not now' }).click();
    await expect(installBanner).toBeHidden();
  });
});
