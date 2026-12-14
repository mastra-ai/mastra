// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import type { ProviderRegistration } from '../../registry.js';
import { createShopifyTools } from './tools.js';

export const shopifyProvider: ProviderRegistration = {
  integrationId: 'shopify',
  envVar: 'MASTRA_SHOPIFY_CONNECTION_ID',
  createTools: createShopifyTools,
};

export { createShopifyTools };
