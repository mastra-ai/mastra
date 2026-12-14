// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import type { ProviderRegistration } from '../../registry.js';
import { createSalesforceTools } from './tools.js';

export const salesforceProvider: ProviderRegistration = {
  integrationId: 'salesforce',
  envVar: 'MASTRA_SALESFORCE_CONNECTION_ID',
  createTools: createSalesforceTools,
};

export { createSalesforceTools };
