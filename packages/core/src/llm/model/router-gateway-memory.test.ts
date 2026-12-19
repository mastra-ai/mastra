import { expect, it } from 'vitest';
import { MastraGateway, gatewayServesObservationalMemory } from './gateways/mastra';
import { ModelRouterLanguageModel } from './router';

it('keeps older memory processors local regardless of the Gateway key format', async () => {
  const apiKey = 'msk_project';
  const router = new ModelRouterLanguageModel('mastra/openai/gpt-5', [new MastraGateway({ apiKey })]);
  expect(await router.isGatewayMemoryManaged()).toBe(false);
  expect(gatewayServesObservationalMemory(apiKey)).toBe(false);
});
