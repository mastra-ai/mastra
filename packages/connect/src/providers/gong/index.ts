// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import type { ProviderRegistration } from '../../registry.js';
import { createGongTools } from './tools.js';

export const gongProvider: ProviderRegistration = {
  integrationId: 'gong',
  envVar: 'MASTRA_GONG_CONNECTION_ID',
  createTools: createGongTools,
};

export { createGongTools };
