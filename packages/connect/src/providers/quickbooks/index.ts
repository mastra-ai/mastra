// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import type { ProviderRegistration } from '../../registry.js';
import { createQuickbooksTools } from './tools.js';

export const quickbooksProvider: ProviderRegistration = {
  integrationId: 'quickbooks',
  envVar: 'MASTRA_QUICKBOOKS_CONNECTION_ID',
  createTools: createQuickbooksTools,
};

export { createQuickbooksTools };
