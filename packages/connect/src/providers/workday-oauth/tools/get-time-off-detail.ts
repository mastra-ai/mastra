// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getTimeOffDetailInputSchema = z
  .object({
    workerId: z.string().describe('The unique identifier of the worker whose time-off detail is being retrieved.'),
    timeOffDetailId: z.string().describe('The unique identifier of the specific time-off detail entry to retrieve.'),
  })
  .describe('Input parameters for retrieving a single Workday time-off detail.');

const WorkdayReferenceSchema = z.object({
  id: z.string().optional().describe('The unique identifier of the referenced resource.'),
  descriptor: z.string().optional().describe('A human-readable name or description of the referenced resource.'),
});

export const getTimeOffDetailOutputSchema = z
  .object({
    timeOffEntryId: z.string().describe('The unique identifier for this time-off detail entry.'),
    timeOffType: WorkdayReferenceSchema.optional().describe(
      'The type of time off (e.g., Basic Time Off, Annual Leave).',
    ),
    timeOffEventId: WorkdayReferenceSchema.optional().describe(
      'The parent time-off event associated with this detail.',
    ),
    worker: WorkdayReferenceSchema.optional().describe('The worker associated with this time-off detail.'),
    status: WorkdayReferenceSchema.optional().describe(
      'The current status of the time-off request (e.g., Submitted, Approved).',
    ),
    date: z.string().optional().describe('The date of the time-off entry. Format: YYYY-MM-DD.'),
    comment: z.string().optional().describe('An optional comment associated with the time-off request.'),
    unit: WorkdayReferenceSchema.optional().describe(
      'The unit of measurement for the time-off quantity (e.g., Days, Hours).',
    ),
    quantity: z.string().optional().describe('The quantity of time off requested in the specified unit.'),
  })
  .passthrough()
  .describe('Output shape for a single Workday time-off detail entry.');

export function getTimeOffDetailTool(proxy: PlatformProxy) {
  return createTool({
    id: 'workday_oauth_get_time_off_detail',
    description: "Get a single time-off entry's details.",
    inputSchema: getTimeOffDetailInputSchema,
    outputSchema: getTimeOffDetailOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getTimeOffDetailOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const connection = await platformProxy.getConnection();
      const configTenant = connection.connection_config?.['tenant'];
      let tenant = typeof configTenant === 'string' && configTenant.length > 0 ? configTenant : undefined;
      if (tenant === undefined) {
        const metadataTenant = (await platformProxy.getMetadata<{ tenant?: string }>())?.['tenant'];
        tenant = typeof metadataTenant === 'string' && metadataTenant.length > 0 ? metadataTenant : undefined;
      }
      if (tenant === undefined) {
        throw new platformProxy.ActionError({
          type: 'missing_tenant',
          message:
            'Workday tenant is not configured. Set a non-empty tenant string in the connection config (preferred) or in the connection metadata.',
        });
      }

      const response = await platformProxy.get({
        // https://community.workday.com/api/reference/absence-management/get-time-off-details
        endpoint: `absenceManagement/v4/${encodeURIComponent(tenant)}/workers/${encodeURIComponent(input.workerId)}/timeOffDetails/${encodeURIComponent(input.timeOffDetailId)}`,
        retries: 3,
      });

      if (!response.data || typeof response.data !== 'object') {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: 'Time-off detail not found or empty response received.',
          workerId: input.workerId,
          timeOffDetailId: input.timeOffDetailId,
        });
      }

      const parsed = getTimeOffDetailOutputSchema.parse(response.data);

      return parsed;
    },
  });
}
