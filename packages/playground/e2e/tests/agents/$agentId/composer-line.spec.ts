import type { Page } from '@playwright/test';
import { test, expect } from '@playwright/test';
import { resetStorage } from '../../__utils__/reset-storage';

/**
 * FEATURE: One-line composer
 * USER STORY: As a user reading a conversation, I want the composer to take one line while my text fits,
 * and to open into a full box only when it no longer does, without the Send button jumping away.
 * BEHAVIOR UNDER TEST: focus keeps one line, a draft too long for the line opens the composer upward,
 * clearing it closes it again, a long draft keeps it open after blur, and Send keeps its place throughout.
 * Studio focuses the input once it can be used, so each test waits for that and blurs it to reach the idle line.
 */

const box = (page: Page) => page.locator('[data-slot="composer-box"]');
const height = async (page: Page) => (await box(page).boundingBox())?.height ?? 0;
const settledHeight = async (page: Page) => {
  await expect
    .poll(() =>
      page
        .locator('[data-slot="composer"]')
        .evaluate(
          root =>
            root
              .getAnimations({ subtree: true })
              .filter(
                animation => animation.playState === 'running' && animation.effect?.getTiming().iterations !== Infinity,
              ).length,
        ),
    )
    .toBe(0);
  return height(page);
};
const gotoIdleComposer = async (page: Page) => {
  await page.goto('/agents/weather-agent/chat/new');
  const input = page.getByPlaceholder('Enter your message');
  await expect(input).toBeFocused();
  await input.blur();
  return { input, idleHeight: await settledHeight(page) };
};
const sendPosition = async (page: Page) => {
  const rect = await page.getByRole('button', { name: 'Send' }).boundingBox();
  return { x: rect?.x ?? 0, y: rect?.y ?? 0 };
};
const expectSamePlace = (actual: { x: number; y: number }, expected: { x: number; y: number }) => {
  expect(Math.abs(actual.x - expected.x)).toBeLessThan(1);
  expect(Math.abs(actual.y - expected.y)).toBeLessThan(1);
};

interface Control {
  name: string;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/**
 * Optionally focuses or blurs the input, then pauses the glide at a fraction of its length and reads the toolbar
 * controls a user can see there. One task, so no glide runs ahead of the pause on a slow machine.
 */
const freezeGlideAt = (page: Page, fraction: number, start?: 'focus' | 'blur') =>
  page.locator('[data-slot="composer"]').evaluate(
    (root, [fraction, start]): Control[] => {
      const input = root.querySelector<HTMLTextAreaElement>('[data-slot="composer-input"]');
      if (start === 'focus') input?.focus();
      if (start === 'blur') input?.blur();
      const glides = root
        .getAnimations({ subtree: true })
        .filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime ?? Infinity));
      for (const glide of glides) {
        glide.pause();
        glide.currentTime = Number(glide.effect?.getComputedTiming().endTime ?? 0) * Number(fraction);
      }
      const controls = root.querySelectorAll<HTMLElement>(
        '[data-slot="composer-actions-start"] button, [data-slot="composer-actions-end"] button',
      );
      // What draws is the content box: a collapsing control keeps its transparent border and padding, clipped empty.
      return [...controls]
        .map(control => {
          const style = getComputedStyle(control);
          const { left, right, top, bottom } = control.getBoundingClientRect();
          const start = Number.parseFloat(style.borderLeftWidth) + Number.parseFloat(style.paddingLeft);
          const end = Number.parseFloat(style.borderRightWidth) + Number.parseFloat(style.paddingRight);
          const shown = style.visibility !== 'hidden' && Number(style.opacity) > 0.05;
          const name = control.getAttribute('aria-label') ?? control.textContent ?? '';
          return { name, left: left + start, right: shown ? right - end : left + start, top, bottom };
        })
        .filter(control => control.right - control.left > 0.5);
    },
    [fraction, start] as const,
  );
const finishGlide = (page: Page) =>
  page.locator('[data-slot="composer"]').evaluate(root => {
    for (const animation of root.getAnimations({ subtree: true })) {
      if (Number.isFinite(animation.effect?.getComputedTiming().endTime ?? Infinity)) animation.finish();
    }
  });
const overlaps = (controls: Control[]) =>
  controls.flatMap((a, i) =>
    controls
      .slice(i + 1)
      .filter(
        b =>
          Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
          Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1,
      )
      .map(b => `${a.name} / ${b.name}`),
  );
const detailCount = (page: Page) => page.locator('[data-slot="composer-actions-detail"] > *').count();

const LONG_DRAFT =
  'What is the weather in Paris this weekend, and should I pack an umbrella, a warm coat, or sunglasses for the trip?';

test.describe('One-line composer', () => {
  test.afterEach(async () => {
    await resetStorage();
  });

  test.describe('when the user focuses the input and types', () => {
    test('stays one line until the draft no longer fits, then opens upward without moving Send', async ({ page }) => {
      const { input, idleHeight } = await gotoIdleComposer(page);
      const idleSend = await sendPosition(page);

      await input.click();
      expect(await settledHeight(page)).toBe(idleHeight);

      await input.fill('Paris?');
      expect(await settledHeight(page)).toBe(idleHeight);

      await input.fill(LONG_DRAFT);
      await expect.poll(() => height(page)).toBeGreaterThan(idleHeight);
      await settledHeight(page);
      expectSamePlace(await sendPosition(page), idleSend);

      await input.fill('');
      await expect.poll(() => height(page)).toBe(idleHeight);
    });
  });

  test.describe('when the user leaves a long draft behind', () => {
    test('keeps the composer open', async ({ page }) => {
      const { input, idleHeight } = await gotoIdleComposer(page);

      await input.fill(LONG_DRAFT);
      const openHeight = await settledHeight(page);
      expect(openHeight).toBeGreaterThan(idleHeight);

      await input.blur();
      expect(await settledHeight(page)).toBe(openHeight);
    });
  });

  test.describe('when the user focuses and leaves the input', () => {
    test.use({ reducedMotion: 'no-preference' });

    test('slides the toolbar controls aside without drawing one on another', async ({ page }) => {
      await gotoIdleComposer(page);
      expect(await detailCount(page)).toBeGreaterThan(0);

      for (const fraction of [0.1, 0.25, 0.5, 0.75, 0.9]) {
        expect(overlaps(await freezeGlideAt(page, fraction, 'focus'))).toEqual([]);
        await finishGlide(page);

        expect(overlaps(await freezeGlideAt(page, fraction, 'blur'))).toEqual([]);
        await finishGlide(page);
      }
    });

    test('ends each glide where the controls settle', async ({ page }) => {
      await gotoIdleComposer(page);

      for (const start of ['focus', 'blur'] as const) {
        const landing = await freezeGlideAt(page, 0.9999, start);
        await finishGlide(page);
        await settledHeight(page);
        const settled = await freezeGlideAt(page, 1);
        for (const control of landing) {
          const now = settled.find(other => other.name === control.name);
          expect(now, control.name).toBeDefined();
          expect(Math.abs((now?.left ?? 0) - control.left), control.name).toBeLessThan(0.5);
        }
      }
    });

    test('keeps every control in place when the user comes back mid-glide', async ({ page }) => {
      const { input } = await gotoIdleComposer(page);
      await input.focus();
      await settledHeight(page);

      for (const fraction of [0.25, 0.5, 0.75]) {
        const before = await freezeGlideAt(page, fraction, 'blur');
        const after = await freezeGlideAt(page, 0, 'focus');
        for (const control of before) {
          const now = after.find(other => other.name === control.name);
          expect(now, control.name).toBeDefined();
          expect(Math.abs((now?.left ?? 0) - control.left), control.name).toBeLessThan(0.5);
        }
        await finishGlide(page);
        await settledHeight(page);
      }
    });
  });
});
