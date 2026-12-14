// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getCrmRequestStatusInputSchema = z.object({
  integrationId: z
    .union([z.string(), z.number()])
    .describe('Integration ID generated when creating the integration. Example: "5517027188234206000"'),
  clientRequestId: z
    .string()
    .describe('The client request ID used in the asynchronous endpoint you want to get a status for. Example: abc-123'),
});

const LineErrorSchema = z.object({
  line: z.number().nullish(),
  description: z.string().nullish(),
});

export const getCrmRequestStatusOutputSchema = z.object({
  requestId: z.string().describe('A Gong request reference ID, generated for this request.'),
  status: z.enum(['PENDING', 'IN_PROGRESS', 'DONE', 'FAILED']).or(z.string()).describe('Request status.').nullable(),
  errors: z.array(LineErrorSchema).nullish().describe('List of errors when status is FAILED.'),
  totalErrorCount: z.number().nullish().describe('Number of objects that failed parsing.'),
  totalSuccessCount: z.number().nullish().describe('Number of valid objects.'),
});

const ErrorResponseSchema = z.object({
  requestId: z.string().optional(),
  errors: z.array(z.string()).optional(),
});

export function getCrmRequestStatusTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_get_crm_request_status',
    description: 'Check the status of an async CRM upload request.',
    inputSchema: getCrmRequestStatusInputSchema,
    outputSchema: getCrmRequestStatusOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getCrmRequestStatusOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.get({
        // https://help.gong.io/apidocs/get-request-status-v2crmrequest-status
        endpoint: '/v2/crm/request-status',
        params: {
          integrationId: String(input.integrationId),
          clientRequestId: input.clientRequestId,
        },
        retries: 3,
      });

      if (response.status !== 200) {
        const errorData = ErrorResponseSchema.parse(response.data);
        throw new platformProxy.ActionError({
          type: 'api_error',
          message: `Gong API returned status ${response.status}`,
          requestId: errorData.requestId,
          errors: errorData.errors,
        });
      }

      const data = getCrmRequestStatusOutputSchema.parse(response.data);
      return data;
    },
  });
}
