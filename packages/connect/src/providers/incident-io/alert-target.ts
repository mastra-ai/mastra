// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { z } from 'zod';

export const alertTarget = {
  alert_id: z.string().min(1).optional().describe('The ID of the alert. Provide this or alert_group_id, not both.'),
  alert_group_id: z
    .string()
    .min(1)
    .optional()
    .describe('The ID of the alert group. Provide this or alert_id, not both.'),
};

export const hasOneAlertTarget = (value: { alert_id?: string; alert_group_id?: string }) =>
  (value.alert_id === undefined) !== (value.alert_group_id === undefined);

export const alertTargetMessage = { message: 'Provide exactly one of alert_id or alert_group_id.' };
