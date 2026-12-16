// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const listWorkerTimeOffInputSchema = z
  .object({
    workerId: z
      .string()
      .describe('The Workday worker ID to query time-off entries for. Example: "baf00a57d25f10098e0ac975d7070000"'),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Pagination offset for skipping results. Omit for the first page.'),
    limit: z.number().int().min(1).optional().describe('Maximum number of results to return per page.'),
  })
  .describe("Input for listing a worker's time-off entries.");

const ProviderDescriptorSchema = z.object({
  id: z.string().optional(),
  descriptor: z.string().optional(),
});

const ProviderTimeOffEntrySchema = z
  .object({
    timeOffEntryId: z.string().optional(),
    timeOffEventId: ProviderDescriptorSchema.optional(),
    worker: ProviderDescriptorSchema.optional(),
    date: z.string().optional(),
    timeOffType: ProviderDescriptorSchema.optional(),
    status: ProviderDescriptorSchema.optional(),
    quantity: z.string().optional(),
    unit: ProviderDescriptorSchema.optional(),
    comment: z.string().optional(),
  })
  .passthrough();

const ProviderResponseSchema = z
  .object({
    data: z.array(ProviderTimeOffEntrySchema).optional(),
    total: z.number().optional(),
  })
  .passthrough();

const TimeOffEntrySchema = z.object({
  id: z.string().describe('Unique identifier for the time-off entry. Example: "827db9d515f610015100b890428f0000"'),
  workerId: z
    .string()
    .describe('The Workday worker ID associated with this entry. Example: "baf00a57d25f10098e0ac975d7070000"'),
  date: z.string().optional().describe('The date of the time-off entry in ISO 8601 format. Example: "2024-09-16"'),
  timeOffType: z.string().optional().describe('The type of time off, such as "Basic Time Off" or "Sick Leave".'),
  status: z
    .string()
    .optional()
    .describe('The approval status of the time-off request, such as "Submitted", "Approved", or "Cancelled".'),
  quantity: z.string().optional().describe('The quantity of time-off units requested. Example: "8"'),
  unit: z.string().optional().describe('The unit of measurement for the time-off quantity, such as "Days" or "Hours".'),
  timeOffEventId: z
    .string()
    .optional()
    .describe('The Workday time-off event ID associated with this entry. Example: "827db9d515f610015100b62943010000"'),
  comment: z.string().optional().describe('Optional comment or note attached to the time-off request.'),
});

export const listWorkerTimeOffOutputSchema = z
  .object({
    items: z.array(TimeOffEntrySchema).describe('The list of time-off entries for the worker.'),
    nextOffset: z
      .number()
      .optional()
      .describe('The offset to use for the next page of results. Omit if there are no more pages.'),
    total: z.number().optional().describe('The total number of time-off entries available for this worker.'),
  })
  .describe("Output containing a worker's time-off entries and pagination metadata.");

export function listWorkerTimeOffTool(proxy: PlatformProxy) {
  return createTool({
    id: 'workday_oauth_list_worker_time_off',
    description: "List a worker's time-off/absence entries.",
    inputSchema: listWorkerTimeOffInputSchema,
    outputSchema: listWorkerTimeOffOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listWorkerTimeOffOutputSchema>> => {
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
        // https://community.workday.com/api (gated), referenced via third-party docs: GET absenceManagement/v4/workers/{id}/timeOffDetails
        endpoint: `absenceManagement/v4/${encodeURIComponent(tenant)}/workers/${encodeURIComponent(input.workerId)}/timeOffDetails`,
        params: {
          ...(input.offset !== undefined && { offset: input.offset }),
          ...(input.limit !== undefined && { limit: input.limit }),
        },
        retries: 3,
      });

      const providerResponse = ProviderResponseSchema.parse(response.data);

      const rawPage = providerResponse.data || [];
      const items = rawPage
        .filter((entry): entry is typeof entry & { timeOffEntryId: string } => Boolean(entry.timeOffEntryId))
        .map(entry => {
          return {
            id: entry.timeOffEntryId,
            workerId: entry.worker?.id || input.workerId,
            ...(entry.date !== undefined && { date: entry.date }),
            ...(entry.timeOffType?.descriptor !== undefined && { timeOffType: entry.timeOffType.descriptor }),
            ...(entry.status?.descriptor !== undefined && { status: entry.status.descriptor }),
            ...(entry.quantity !== undefined && { quantity: entry.quantity }),
            ...(entry.unit?.descriptor !== undefined && { unit: entry.unit.descriptor }),
            ...(entry.timeOffEventId?.id !== undefined && { timeOffEventId: entry.timeOffEventId.id }),
            ...(entry.comment !== undefined && { comment: entry.comment }),
          };
        });

      // Advance by the raw page length (not the filtered item count) so skipped entries don't cause overlapping or truncated pages.
      const nextOffset =
        providerResponse.total !== undefined && rawPage.length > 0 ? (input.offset ?? 0) + rawPage.length : undefined;

      const hasMore =
        nextOffset !== undefined && providerResponse.total !== undefined && nextOffset < providerResponse.total;

      return {
        items,
        ...(hasMore && nextOffset !== undefined && { nextOffset: nextOffset }),
        ...(providerResponse.total !== undefined && { total: providerResponse.total }),
      };
    },
  });
}
