import type { BuilderAvailableModelsResponse } from '@mastra/client-js';
import { modelProviders } from '@/domains/datasets/components/__tests__/fixtures/model-providers';

/**
 * `GET /editor/builder/models/available` with no admin model policy: the server returns every connected provider
 * unfiltered, so the model picker lists the same models as `GET /agents/providers`.
 */
export const availableModels: BuilderAvailableModelsResponse = {
  providers: modelProviders.providers.filter(provider => provider.connected),
};
