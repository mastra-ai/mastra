import type { Page } from '@playwright/test';

/** The model picker's trigger. Its title is the picked `provider/model`. */
export const modelTrigger = (page: Page) => page.getByRole('button', { name: /^Model:/ });

/** Opens the model picker, searches for the model under its provider, and picks it. */
export async function pickModel(page: Page, provider: string, model: string) {
  await modelTrigger(page).click();
  await page.getByPlaceholder('Search models').fill(`${provider} ${model}`);
  // An option's title is its model id; its name is the readable one ("GPT-4o mini").
  await page.locator(`[role="option"][title="${model}"]`).first().click();
}
