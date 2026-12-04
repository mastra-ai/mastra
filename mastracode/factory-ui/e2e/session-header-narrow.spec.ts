import { expect, test } from '@playwright/test';
import type { BrowserContext, Locator, Page } from '@playwright/test';
import { http, HttpResponse } from 'msw';

import { workBoardInfo } from './ui/board-catalog';
import { HEAVY, heavySessionHandlers } from './ui/heavy-session';
import { server } from './ui/msw-server';

// The heavy session's card sits in Building; a board can name that phase anything.
const LONG_STAGE =
  'Building the whole change across every package in the repository, then rebuilding it after review and once more before release';
const longStageBoards = {
  boards: [
    {
      ...workBoardInfo,
      phases: workBoardInfo.phases.map(phase =>
        phase.id === 'execute' ? { ...phase, name: LONG_STAGE, title: LONG_STAGE } : phase,
      ),
    },
  ],
};

async function boxOf(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error('not on screen');
  return box;
}

function overlaps(a: { x: number; width: number }, b: { x: number; width: number }) {
  return a.x < b.x + b.width && b.x < a.x + a.width;
}

function relayToFixture(context: BrowserContext, baseURL: string | undefined) {
  return context.route(
    url => url.origin === baseURL && /^\/(web|auth|api)\//.test(url.pathname),
    async route => {
      const request = route.request();
      const response = await fetch(request.url(), { method: request.method() });
      if (response.headers.get('content-type')?.startsWith('text/event-stream')) return response.body?.cancel();
      await route.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: await response.text(),
      });
    },
  );
}

async function openSession(page: Page) {
  await page.goto(`/factories/${HEAVY.factoryId}/workspaces/${HEAVY.sessionId}/threads/${HEAVY.threadId}`);
  const stage = page.getByRole('group', { name: 'Card stage' });
  const current = stage.getByRole('button', { name: `Change stage from ${LONG_STAGE}` });
  await expect(current).toBeVisible();
  await expect(current).toContainText(/\d+[smhd]\b/);
  // Both neighbours and the time in phase share the capsule with the long name.
  await expect(stage.getByRole('button', { name: /^Move back to / })).toBeVisible();
  await expect(stage.getByRole('button', { name: /^Move to / })).toBeVisible();
  return stage;
}

async function expectStageClearOf(stage: Locator, others: Locator[]) {
  // The whole capsule, forward arrow included, stays on screen: the name gives way, not the controls around it.
  const stageBox = await boxOf(stage);
  const viewportWidth = stage.page().viewportSize()!.width;
  expect(stageBox.x).toBeGreaterThanOrEqual(0);
  expect(stageBox.x + stageBox.width).toBeLessThanOrEqual(viewportWidth);
  for (const other of others) {
    const box = await boxOf(other);
    expect(box.width).toBeGreaterThan(0);
    expect(overlaps(stageBox, box)).toBe(false);
  }
}

test.describe('Session header at narrow widths with a long stage name', () => {
  test.beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
  test.afterAll(() => server.close());
  test.afterEach(() => server.resetHandlers());

  test.beforeEach(async ({ context, baseURL }) => {
    server.use(...heavySessionHandlers);
    // The heavy fixture predates model packs; later handlers win.
    server.use(
      http.get('*/web/factory/projects/:id/boards', () => HttpResponse.json(longStageBoards)),
      http.get('*/web/config/default-model', () =>
        HttpResponse.json({ modelId: null, thinkingLevel: null, modelPacks: [], defaultModelPackId: null }),
      ),
    );
    await relayToFixture(context, baseURL);
  });

  test.describe('desktop with the sidebar collapsed', () => {
    test.use({ viewport: { width: 1024, height: 800 } });

    test('keeps the sidebar toggle square and the stage bar between the toggles', async ({ page }) => {
      await page.addInitScript(() => window.localStorage.setItem('mastracode-web:sidebar:state', 'collapsed'));
      const stage = await openSession(page);
      const sidebarToggle = page.getByRole('banner').getByRole('button', { name: 'Toggle sidebar' }).first();
      const toggle = await boxOf(sidebarToggle);
      expect(toggle.width).toBeCloseTo(toggle.height, 0);
      await expectStageClearOf(stage, [sidebarToggle, page.getByRole('button', { name: 'Session panel' })]);
    });
  });

  test.describe('phone', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

    test('keeps the drawer button round and working, and the stage bar clear of the workspace toggle', async ({
      page,
    }) => {
      const stage = await openSession(page);
      const drawer = page.getByRole('button', { name: 'Open navigation menu' });
      const box = await boxOf(drawer);
      expect(box.width).toBeCloseTo(box.height, 0);
      const radius = await drawer.evaluate(button => parseFloat(getComputedStyle(button).borderTopLeftRadius));
      expect(radius).toBeGreaterThanOrEqual(box.height / 2);
      await expectStageClearOf(stage, [page.getByRole('button', { name: 'Session panel' })]);

      await drawer.click();
      await expect(
        page.getByRole('link', { name: 'New session' }).or(page.getByRole('button', { name: 'New session' })),
      ).toBeInViewport();
    });
  });
});
