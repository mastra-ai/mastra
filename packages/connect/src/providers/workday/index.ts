// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import type { ProviderRegistration } from '../../registry.js';
import { createWorkdayTools } from './tools.js';

export const workdayProvider: ProviderRegistration = {
  integrationId: 'workday',
  envVar: 'MASTRA_WORKDAY_CONNECTION_ID',
  aliasIntegrationIds: ['workday-cc'],
  createTools: createWorkdayTools,
};

export { createWorkdayTools };
