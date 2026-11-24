import type { AuthStorage } from '@mastra/code-sdk/auth/storage';
import { ultrafastModelsOf } from '@mastra/code-sdk/providers/codex-catalog';
import { getCredentialProviderId, withCodexFastModels } from '@mastra/code-sdk/providers/model-ids';
import { readCodexAccountSpeedTiers } from '@mastra/code-sdk/providers/openai-codex';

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
  const ultrafastModels = codexOAuth ? ultrafastModelsOf(await readCodexAccountSpeedTiers(authStorage)) : undefined;
  return withCodexFastModels(models, { codexOAuth, ultrafastModels });
}
