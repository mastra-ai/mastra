// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import type { ProviderRegistration } from '../../registry.js';
import { createWorkdayCcTools } from './tools.js';

export const workdayCcProvider: ProviderRegistration = {
  integrationId: 'workday-cc',
  envVar: 'MASTRA_WORKDAY_CC_CONNECTION_ID',
  createTools: createWorkdayCcTools,
};

export { createWorkdayCcTools };
