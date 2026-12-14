// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getBulkAssignmentResultsInputSchema = z.object({
  bulkAssignmentId: z.string().describe('The bulk assignment ID returned by the bulk-assign action. Example: "12345"'),
});

const ProviderBulkAssignmentResultSchema = z
  .object({
    requestId: z.string().optional(),
    bulkAssignmentId: z.string().nullish(),
    status: z.string().nullish(),
    totalProspects: z.number().nullish(),
    succeeded: z.number().nullish(),
    failed: z.number().nullish(),
    errors: z
      .array(
        z
          .object({
            prospectId: z.string().nullish(),
            error: z.string().nullish(),
          })
          .passthrough(),
      )
      .nullish(),
  })
  .passthrough();

export const getBulkAssignmentResultsOutputSchema = z.object({
  requestId: z.string().optional(),
  bulkAssignmentId: z.string().nullish(),
  status: z.string().nullish(),
  totalProspects: z.number().nullish(),
  succeeded: z.number().nullish(),
  failed: z.number().nullish(),
  errors: z
    .array(
      z.object({
        prospectId: z.string().nullish(),
        error: z.string().nullish(),
      }),
    )
    .nullish(),
});

export function getBulkAssignmentResultsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_get_bulk_assignment_results',
    description: 'Poll the results of a bulk prospect-to-flow assignment job.',
    inputSchema: getBulkAssignmentResultsInputSchema,
    outputSchema: getBulkAssignmentResultsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getBulkAssignmentResultsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      let response;
      // @allowTryCatch: Convert provider 404s into a structured output
      // so the action completes gracefully when the bulk assignment does not exist.
      try {
        response = await platformProxy.get({
          // https://help.gong.io/docs/what-the-gong-api-provides
          endpoint: `/v2/flows/prospects/bulk-assignments/${encodeURIComponent(input.bulkAssignmentId)}`,
          retries: 3,
        });
      } catch (err) {
        const errorParse = z
          .object({
            status: z.number().optional(),
            payload: z
              .object({
                errors: z.array(z.string()).optional(),
              })
              .passthrough()
              .optional(),
          })
          .passthrough()
          .safeParse(err);
        if (errorParse.success && errorParse.data.status === 404) {
          return {
            status: 'not_found',
            bulkAssignmentId: input.bulkAssignmentId,
          };
        }
        throw err;
      }

      if (response.status === 404) {
        return {
          status: 'not_found',
          bulkAssignmentId: input.bulkAssignmentId,
        };
      }

      const providerResult = ProviderBulkAssignmentResultSchema.parse(response.data);

      return {
        ...(providerResult.requestId !== undefined && { requestId: providerResult.requestId }),
        ...(providerResult.bulkAssignmentId !== undefined && { bulkAssignmentId: providerResult.bulkAssignmentId }),
        ...(providerResult.status !== undefined && { status: providerResult.status }),
        ...(providerResult.totalProspects !== undefined && { totalProspects: providerResult.totalProspects }),
        ...(providerResult.succeeded !== undefined && { succeeded: providerResult.succeeded }),
        ...(providerResult.failed !== undefined && { failed: providerResult.failed }),
        ...(providerResult.errors != null && {
          errors: providerResult.errors.map(error => ({
            ...(error.prospectId !== undefined && { prospectId: error.prospectId }),
            ...(error.error !== undefined && { error: error.error }),
          })),
        }),
      };
    },
  });
}
