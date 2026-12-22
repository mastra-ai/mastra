import type { Locator, Page } from '@playwright/test';
import { test, expect } from '@playwright/test';

// An app that compiles its own Tailwind loads it after the design system's stylesheet, so these come later in the
// same layer and win every tie.
const LATER_APP_UTILITIES = '@layer utilities { .fixed { position: fixed; } .bg-sidebar { background-color: red; } }';
const SAFE_AREA_TOP_PX = 47;
const TRANSPARENT = 'rgba(0, 0, 0, 0)';

async function openSidebarUnderLaterAppUtilities(page: Page, { withFrame }: { withFrame: boolean }) {
  // Studio has no banner, so the notch inset is what sits above the frame.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: SAFE_AREA_TOP_PX } });
  await page.goto('/agents');
  const trigger = page.getByRole('button', { name: 'Open navigation menu' });
  // Added once Studio has rendered, so the dev server's styles are in and this sheet comes after them.
  await trigger.waitFor();
  await page.addStyleTag({ content: LATER_APP_UTILITIES });
  const frame = page.locator('[data-slot="app-shell-frame"]');
  // Studio always renders AppShell, so the frame drops its opt-in to stand for an app without one.
  if (!withFrame) await frame.evaluate(element => element.removeAttribute('data-sidebar-reveal-container'));
  await trigger.click();

  const sidebar = page.getByRole('dialog', { name: 'Navigation' });
  const panel = sidebar.locator('[data-sidebar-reveal-layer="panel"]');
  await expect(panel).toBeVisible();
  return { frame, panel, scrim: sidebar.getByRole('button', { name: 'Close navigation menu' }) };
}

// The open scrim slides right by the panel's width, so where a layer sits shows in its vertical span.
async function verticalSpanOf(element: Locator) {
  const box = await element.boundingBox();
  return box && { top: box.y, height: box.height };
}

test.describe('when an app stylesheet loaded later has its own .fixed and .bg-sidebar', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('the mobile sidebar still opens inside AppShell, below what sits above the frame', async ({ page }) => {
    const { frame, panel, scrim } = await openSidebarUnderLaterAppUtilities(page, { withFrame: true });

    const frameSpan = await verticalSpanOf(frame);
    expect(frameSpan?.top).toBe(SAFE_AREA_TOP_PX);
    expect(await verticalSpanOf(panel)).toEqual(frameSpan);
    expect(await verticalSpanOf(scrim)).toEqual(frameSpan);
    await expect(panel).toHaveCSS('background-color', TRANSPARENT);
    await expect(panel).toHaveCSS('padding-top', '0px');
  });

  test('a sidebar without a frame covers the viewport, paints its background and clears the notch', async ({
    page,
  }) => {
    const { panel, scrim } = await openSidebarUnderLaterAppUtilities(page, { withFrame: false });

    const viewportSpan = { top: 0, height: 844 };
    expect(await verticalSpanOf(panel)).toEqual(viewportSpan);
    expect(await verticalSpanOf(scrim)).toEqual(viewportSpan);
    await expect(panel).not.toHaveCSS('background-color', TRANSPARENT);
    await expect(panel).toHaveCSS('padding-top', `${SAFE_AREA_TOP_PX}px`);
  });
});
