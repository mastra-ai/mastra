// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import type { ProviderRegistration } from '../../registry.js';
import { createWorkdayOauthTools } from './tools.js';

export const workdayOauthProvider: ProviderRegistration = {
  integrationId: 'workday-oauth',
  envVar: 'MASTRA_WORKDAY_OAUTH_CONNECTION_ID',
  aliasIntegrationIds: ['workday-cc'],
  createTools: createWorkdayOauthTools,
};

export { createWorkdayOauthTools };
