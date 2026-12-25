import type { AuthStorage } from '@mastra/code-sdk/auth/storage';
import { ultrafastModelsOf } from '@mastra/code-sdk/providers/codex-catalog';
import { getCredentialProviderId, withCodexFastModels } from '@mastra/code-sdk/providers/model-ids';
import { readCodexAccountSpeedTiers } from '@mastra/code-sdk/providers/openai-codex';

/** How long opening a picker waits for the account's catalog before it lists Fast entries only. */
const CATALOG_WAIT_MS = 1_500;

/**
 * Adds each connected OpenAI model's Fast entry, and an Ultrafast entry for the models the account's Codex catalog
 * advertises it for, to a model picker's list when OpenAI is signed in with ChatGPT. A catalog that cannot be read adds no
 * Ultrafast entries. A Factory's own list already says which entries exist, so it is left as the Factory sent it.
 */
export async function withFastEntries<T extends { id: string; modelName: string; hasApiKey: boolean }>(
  models: T[],
  { authStorage, factory }: { authStorage?: AuthStorage; factory?: unknown },
): Promise<T[]> {
  if (factory) return models;
  const codexOAuth = authStorage?.get(getCredentialProviderId('openai'))?.type === 'oauth';
  // The catalog can only add an entry under a connected OpenAI model, and it is only worth a wait that is bounded.
  const asksCatalog = codexOAuth && models.some(model => model.hasApiKey && model.id.startsWith('openai/'));
  const ultrafastModels = asksCatalog
    ? ultrafastModelsOf(await readCodexAccountSpeedTiers(authStorage, { waitMs: CATALOG_WAIT_MS }))
    : undefined;
  return withCodexFastModels(models, { codexOAuth, ultrafastModels });
}
