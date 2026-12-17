import type { Page } from '@playwright/test';

/** The model picker's trigger. Its title is the picked `provider/model`. */
export const modelTrigger = (page: Page) => page.getByRole('button', { name: /^Model:/ });

/** With the picker open, shows the provider's models from the menu under the list (there's no menu with one provider). */
export async function showProvider(page: Page, provider: string) {
  const menu = page.getByRole('button', { name: /^Provider/ });
  if ((await menu.count()) === 0) return;
  await menu.click();
  // An item's text is the provider's name, then "Needs a key" when it has none.
  await page
    .getByRole('menuitem')
    .filter({ hasText: new RegExp(`^${provider}(Needs a key)?$`) })
    .first()
    .click();
}

/** Opens the model picker, switches to the provider, searches for the model and picks it. */
export async function pickModel(page: Page, provider: string, model: string) {
  await modelTrigger(page).click();
  await showProvider(page, provider);
  await page.getByPlaceholder('Search models').fill(model);
  // An option's title is the path it's saved as ("openai/gpt-4o-mini"); its name is the readable one.
  await page.locator(`[role="option"][title$="/${model}"]`).first().click();
}
