// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const unassignFlowByCrmIdInputSchema = z.object({
  crmProspectIds: z.array(z.string().describe('CRM prospect ID. Example: a5V1Q00A120DP4CVAW')),
  flowId: z
    .string()
    .optional()
    .describe('The identifier of the flow to unassign the prospects from. If omitted, removes from all flows.'),
  unassignedByUserEmail: z
    .string()
    .optional()
    .describe('The email address of the Gong user requesting to remove prospects from the flow.'),
});

const AxiosErrorSchema = z.object({
  response: z.object({ status: z.number(), data: z.unknown().optional() }).optional(),
  status: z.number().optional(),
});

const ProviderResponseSchema = z.object({
  requestId: z.string().optional(),
  unassignedFlowInstanceIds: z.array(z.string()).nullish(),
});

const ErrorResponseSchema = z.object({
  requestId: z.string().optional(),
  errors: z.array(z.string()).optional(),
});

export const unassignFlowByCrmIdOutputSchema = z.object({
  results: z
    .array(
      z.object({
        crmProspectId: z.string().nullable(),
        requestId: z.string().optional(),
        unassignedFlowInstanceIds: z.array(z.string()).nullish(),
        error: z.string().nullish(),
      }),
    )
    .nullable(),
});

export function unassignFlowByCrmIdTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_unassign_flow_by_crm_id',
    description: 'Unassign prospects from an Engage flow using their CRM prospect IDs',
    inputSchema: unassignFlowByCrmIdInputSchema,
    outputSchema: unassignFlowByCrmIdOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof unassignFlowByCrmIdOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const results: z.infer<typeof unassignFlowByCrmIdOutputSchema>['results'] = [];

      for (const crmProspectId of input.crmProspectIds) {
        const body: Record<string, unknown> = {
          crmProspectId,
        };

        if (input.flowId !== undefined) {
          body['flowId'] = input.flowId;
        }

        if (input.unassignedByUserEmail !== undefined) {
          body['unassignedByUserEmail'] = input.unassignedByUserEmail;
        }

        let response: Awaited<ReturnType<typeof platformProxy.post>>;
        // @allowTryCatch nango.post throws on non-2xx; catch per-prospect so one failure doesn't abort the batch.
        try {
          response = await platformProxy.post({
            // https://help.gong.io/apidocs/unassign-flows-by-crm-prospect-id-v2flowsprospectsunassign-flows-by-crm-id-1
            endpoint: '/v2/flows/prospects/unassign-flows-by-crm-id',
            data: body,
            retries: 3,
          });
        } catch (err) {
          const parsedErr = AxiosErrorSchema.safeParse(err);
          const data = parsedErr.success ? parsedErr.data.response?.data : undefined;
          const parsedErrBody = ErrorResponseSchema.safeParse(data);
          results.push({
            crmProspectId,
            error:
              parsedErrBody.success && parsedErrBody.data.errors?.length
                ? parsedErrBody.data.errors.join(', ')
                : String(err),
          });
          continue;
        }

        // A successful response must have unassignedFlowInstanceIds; error responses carry an errors array.
        const errorResponse = ErrorResponseSchema.safeParse(response.data);
        if (errorResponse.success && errorResponse.data.errors !== undefined && errorResponse.data.errors.length > 0) {
          results.push({
            crmProspectId,
            error: errorResponse.data.errors.join(', '),
          });
          continue;
        }

        const successResponse = ProviderResponseSchema.safeParse(response.data);
        if (successResponse.success) {
          results.push({
            crmProspectId,
            ...(successResponse.data.requestId !== undefined && { requestId: successResponse.data.requestId }),
            ...(successResponse.data.unassignedFlowInstanceIds !== undefined && {
              unassignedFlowInstanceIds: successResponse.data.unassignedFlowInstanceIds,
            }),
          });
          continue;
        }

        results.push({
          crmProspectId,
          error: 'Unknown error occurred',
        });
      }

      return { results };
    },
  });
}
