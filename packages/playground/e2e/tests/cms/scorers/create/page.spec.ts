import type { Page } from '@playwright/test';
import { test, expect } from '@playwright/test';
import { modelTrigger, pickModel, showProvider } from '../../../__utils__/model-picker';
import { resetStorage } from '../../../__utils__/reset-storage';
import { expectCurrentBreadcrumb } from '../../../__utils__/route-header';

// Helper to generate unique scorer names
function uniqueScorerName(prefix = 'Test Scorer') {
  return `${prefix} ${Date.now().toString(36)}`;
}

// Helper to fill scorer form fields
async function fillScorerFields(
  page: Page,
  options: {
    name?: string;
    description: string;
    provider?: string;
    model?: string;
    scoreRangeMin?: string;
    scoreRangeMax?: string;
    samplingType?: 'ratio' | 'none';
    samplingRate?: string;
    instructions: string;
  },
) {
  if (options.name !== undefined) {
    const nameInput = page.getByRole('textbox', { name: /^Name/ });
    await nameInput.clear();
    await nameInput.fill(options.name);
  }

  if (options.description !== undefined) {
    const descInput = page.getByRole('textbox', { name: /^Description/ });
    await descInput.clear();
    await descInput.fill(options.description);
  }

  if (options.model !== undefined) {
    await pickModel(page, options.provider ?? '', options.model);
  }

  if (options.scoreRangeMin !== undefined) {
    const minInput = page.getByPlaceholder('Min');
    await minInput.clear();
    await minInput.fill(options.scoreRangeMin);
  }

  if (options.scoreRangeMax !== undefined) {
    const maxInput = page.getByPlaceholder('Max');
    await maxInput.clear();
    await maxInput.fill(options.scoreRangeMax);
  }

  if (options.samplingType !== undefined) {
    if (options.samplingType === 'ratio') {
      await page.getByRole('radio', { name: 'Ratio' }).click();
    } else {
      await page.getByRole('radio', { name: 'None' }).click();
    }
  }

  if (options.samplingRate !== undefined) {
    const rateInput = page.getByPlaceholder('Rate (0-1)');
    await rateInput.clear();
    await rateInput.fill(options.samplingRate);
  }

  if (options.instructions !== undefined) {
    const editor = page.locator('.cm-content');
    await editor.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type(options.instructions);
  }
}

// Helper to fill all required fields with valid data
async function fillRequiredFields(page: Page, scorerName?: string) {
  await fillScorerFields(page, {
    name: scorerName || uniqueScorerName(),
    description: 'Test scorer description',
    provider: 'OpenAI',
    model: 'gpt-4o-mini',
    instructions: 'Test instructions',
  });
}

test.afterEach(async () => {
  await resetStorage();
});

/** Edit lives in the stored scorer's actions menu on the detail page. */
async function openEditPage(page: Page) {
  const menu = page.getByRole('button', { name: 'Scorer actions menu' });
  await expect(menu).toBeVisible({ timeout: 10000 });
  await menu.click();
  await page.getByRole('menuitem', { name: 'Edit scorer' }).click();
}

test.describe('CMS create scorer page', () => {
  test.describe('when the create page first loads', () => {
    test('displays page title and header correctly', async ({ page }) => {
      await page.goto('/cms/scorers/create');

      await expect(page).toHaveTitle(/Mastra Studio/);
      await expectCurrentBreadcrumb(page, 'Create scorer');
    });

    test('displays Create scorer button', async ({ page }) => {
      await page.goto('/cms/scorers/create');

      const createButton = page.getByRole('button', { name: 'Create scorer' });
      await expect(createButton).toBeVisible();
      await expect(createButton).toBeEnabled();
    });
  });

  test.describe('when the scorer name is empty', () => {
    test.beforeEach(async ({ page }) => {
      await page.goto('/cms/scorers/create');
    });

    test('shows validation error when name is empty', async ({ page }) => {
      await fillScorerFields(page, {
        description: 'Test description',
        provider: 'OpenAI',
        model: 'gpt-4o-mini',
        instructions: 'Test instructions',
      });

      await page.getByRole('button', { name: 'Create scorer' }).click();

      await expect(page.getByText('Name is required')).toBeVisible();
    });
  });

  test.describe('when the empty scorer form is submitted', () => {
    test.beforeEach(async ({ page }) => {
      await page.goto('/cms/scorers/create');
    });

    test('shows error toast when submitting empty form', async ({ page }) => {
      await page.getByRole('button', { name: 'Create scorer' }).click();

      await expect(page.getByText('Please fill in all required fields')).toBeVisible();
    });
  });

  test.describe('when a scorer is created and saved', () => {
    test('creates scorer and redirects to detail page', async ({ page }) => {
      await page.goto('/cms/scorers/create');

      const scorerName = uniqueScorerName('Persistence Test');
      await fillRequiredFields(page, scorerName);

      await page.getByRole('button', { name: 'Create scorer' }).click();

      await expect(page).toHaveURL(/\/scorers\/[a-zA-Z0-9-]+/, { timeout: 15000 });
      await expect(page.getByText('Scorer created successfully')).toBeVisible();
    });

    test('persists all fields and verifies them on edit page', async ({ page }) => {
      await page.goto('/cms/scorers/create');

      const scorerName = uniqueScorerName('Full Persist');
      const description = 'A comprehensive test scorer';
      const instructions = 'Score the response based on accuracy and completeness.';

      await fillScorerFields(page, {
        name: scorerName,
        description,
        provider: 'OpenAI',
        model: 'gpt-4o-mini',
        scoreRangeMin: '0',
        scoreRangeMax: '10',
        samplingType: 'ratio',
        samplingRate: '0.5',
        instructions,
      });

      await page.getByRole('button', { name: 'Create scorer' }).click();

      await expect(page).toHaveURL(/\/scorers\/[a-zA-Z0-9-]+/, { timeout: 15000 });

      await openEditPage(page);

      // Wait for the edit page to load
      await expect(page).toHaveURL(/\/cms\/scorers\/[a-zA-Z0-9-]+\/edit/, { timeout: 15000 });

      // Verify the route header tracks the scorer being edited
      await expectCurrentBreadcrumb(page, scorerName);

      // Verify Publish button is visible
      await expect(page.getByRole('button', { name: 'Publish' })).toBeVisible();

      // Verify name
      await expect(page.getByRole('textbox', { name: /^Name/ })).toHaveValue(scorerName);

      // Verify description
      await expect(page.getByRole('textbox', { name: /^Description/ })).toHaveValue(description);

      // Verify provider/model selections persisted on the edit page (the fields show the picked values).
      await expect(modelTrigger(page)).toHaveAttribute('title', 'openai/gpt-4o-mini');

      // Verify score range
      await expect(page.getByPlaceholder('Min')).toHaveValue('0');
      await expect(page.getByPlaceholder('Max')).toHaveValue('10');

      // Verify sampling type is ratio
      await expect(page.getByRole('radio', { name: 'Ratio' })).toBeChecked();

      // Verify sampling rate
      await expect(page.getByPlaceholder('Rate (0-1)')).toHaveValue('0.5');

      // Verify instructions
      await expect(page.locator('.cm-content')).toContainText(instructions);
    });

    test('persists minimal fields with correct defaults on edit page', async ({ page }) => {
      await page.goto('/cms/scorers/create');

      const scorerName = uniqueScorerName('Minimal Persist');
      await fillRequiredFields(page, scorerName);

      await page.getByRole('button', { name: 'Create scorer' }).click();

      await expect(page).toHaveURL(/\/scorers\/[a-zA-Z0-9-]+/, { timeout: 15000 });

      await openEditPage(page);

      await expect(page).toHaveURL(/\/cms\/scorers\/[a-zA-Z0-9-]+\/edit/, { timeout: 15000 });

      // Verify name is set
      await expect(page.getByRole('textbox', { name: /^Name/ })).toBeVisible({ timeout: 10000 });
      await expect(page.getByRole('textbox', { name: /^Name/ })).toHaveValue(scorerName);

      // Verify description has the value set by fillRequiredFields
      await expect(page.getByRole('textbox', { name: /^Description/ })).toHaveValue('Test scorer description');

      // Verify default score range (0-1)
      await expect(page.getByPlaceholder('Min')).toHaveValue('0');
      await expect(page.getByPlaceholder('Max')).toHaveValue('1');

      // Verify ratio rate input is not visible (sampling type is none by default)
      await expect(page.getByPlaceholder('Rate (0-1)')).not.toBeVisible();
    });
  });

  test.describe('when scorer creation fails on the server', () => {
    test('shows error toast and allows retry on creation failure', async ({ page }) => {
      await page.route('**/stored/scorers', route => {
        if (route.request().method() === 'POST') {
          route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ message: 'Internal server error' }),
          });
        } else {
          route.continue();
        }
      });

      await page.goto('/cms/scorers/create');

      await fillRequiredFields(page, uniqueScorerName('Error Test'));

      await page.getByRole('button', { name: 'Create scorer' }).click();

      await expect(page.getByText(/Failed to create scorer/i)).toBeVisible({ timeout: 10000 });

      // Should stay on create page with button still enabled
      await expect(page).toHaveURL(/\/cms\/scorers\/create/);
      await expect(page.getByRole('button', { name: 'Create scorer' })).toBeEnabled();
    });
  });

  test.describe('when navigating back to the create page after a creation', () => {
    test('shows clean form when navigating back to create page', async ({ page }) => {
      await page.goto('/cms/scorers/create');

      const scorerName = uniqueScorerName('Reset Test');
      await fillRequiredFields(page, scorerName);

      await page.getByRole('button', { name: 'Create scorer' }).click();
      await expect(page).toHaveURL(/\/scorers\/[a-zA-Z0-9-]+/, { timeout: 15000 });

      // Navigate back to create page
      await page.goto('/cms/scorers/create');

      // Form should be empty
      await expect(page.getByRole('textbox', { name: /^Name/ })).toHaveValue('');
      await expect(page.getByRole('textbox', { name: /^Description/ })).toHaveValue('');
    });
  });

  test.describe('when picking a model', () => {
    test("lists a provider's models when searching for it", async ({ page }) => {
      await page.goto('/cms/scorers/create');

      await modelTrigger(page).click();
      await showProvider(page, 'OpenAI');
      await page.getByPlaceholder('Search models').fill('gpt-4');

      await expect(page.locator('[role="option"][title^="openai/gpt-4"]').first()).toBeVisible();
    });
  });
});
