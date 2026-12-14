// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const assignProspectsCoolOffOverrideInputSchema = z.object({
  flowId: z.string().describe('The Gong Engage Flow ID to assign the contacts to. Example: 1695493301223590792'),
  crmProspectsIds: z
    .array(z.string())
    .describe(
      'The CRM IDs of the contacts or leads that should be assigned to a flow. Up to 100 prospects per request. Example: ["a5V1Q00A120DP4CVAW"]',
    ),
  flowInstanceOwnerEmail: z
    .string()
    .describe('The email of the Gong user who owns the flow to-dos. Example: test@test.com'),
});

const ProviderAssignedFlowSchema = z.object({
  flowId: z.string().optional(),
  flowName: z.string().nullish(),
  crmProspectId: z.string().nullish(),
  flowInstanceId: z.string().nullish(),
  flowInstanceOwnerEmail: z.string().nullish(),
  flowInstanceOwnerFullName: z.string().nullish(),
  flowInstanceCreateDate: z.string().nullish(),
});

const ProviderSuccessResponseSchema = z.object({
  requestId: z.string().optional(),
  prospectsAssigned: z.array(ProviderAssignedFlowSchema).nullish(),
});

const ProviderErrorResponseSchema = z.object({
  requestId: z.string().optional(),
  errors: z.array(z.string()).nullish(),
});

const AssignedFlowSchema = z.object({
  flowId: z.string().optional(),
  flowName: z.string().nullish(),
  crmProspectId: z.string().nullish(),
  flowInstanceId: z.string().nullish(),
  flowInstanceOwnerEmail: z.string().nullish(),
  flowInstanceOwnerFullName: z.string().nullish(),
  flowInstanceCreateDate: z.string().nullish(),
});

export const assignProspectsCoolOffOverrideOutputSchema = z.object({
  requestId: z.string().optional(),
  prospectsAssigned: z.array(AssignedFlowSchema).nullish(),
  errors: z.array(z.string()).nullish(),
});

export function assignProspectsCoolOffOverrideTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_assign_prospects_cool_off_override',
    description: 'Assign prospects to a Gong Engage flow bypassing the cool-off period restriction.',
    inputSchema: assignProspectsCoolOffOverrideInputSchema,
    outputSchema: assignProspectsCoolOffOverrideOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof assignProspectsCoolOffOverrideOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // https://help.gong.io/docs/gong-engage-api-capabilities
      const config = {
        endpoint: '/v2/flows/prospects/assign/cool-off-override',
        data: {
          flowId: input.flowId,
          crmProspectsIds: input.crmProspectsIds,
          flowInstanceOwnerEmail: input.flowInstanceOwnerEmail,
        },
        retries: 3,
      };

      // @allowTryCatch The API returns 404 for missing or deleted flows. We catch it to
      // surface the error in the output instead of letting the generic HTTP error bubble up.
      try {
        const response = await platformProxy.post(config);
        if (response.status >= 400) {
          const parsedError = ProviderErrorResponseSchema.safeParse(response.data);
          if (parsedError.success) {
            return {
              requestId: parsedError.data.requestId,
              errors: parsedError.data.errors,
            };
          }
        }

        const providerResponse = ProviderSuccessResponseSchema.parse(response.data);

        return {
          requestId: providerResponse.requestId,
          prospectsAssigned: providerResponse.prospectsAssigned?.map(prospect => ({
            flowId: prospect.flowId,
            flowName: prospect.flowName,
            crmProspectId: prospect.crmProspectId,
            flowInstanceId: prospect.flowInstanceId,
            flowInstanceOwnerEmail: prospect.flowInstanceOwnerEmail,
            flowInstanceOwnerFullName: prospect.flowInstanceOwnerFullName,
            flowInstanceCreateDate: prospect.flowInstanceCreateDate,
          })),
        };
      } catch (err) {
        const errorResponseData = err instanceof Error ? Reflect.get(err, 'response') : undefined;
        const errorData =
          errorResponseData !== null &&
          errorResponseData !== undefined &&
          typeof errorResponseData === 'object' &&
          'data' in errorResponseData
            ? Reflect.get(errorResponseData, 'data')
            : undefined;

        if (errorData !== undefined) {
          const parsedError = ProviderErrorResponseSchema.safeParse(errorData);
          if (parsedError.success) {
            return {
              requestId: parsedError.data.requestId,
              errors: parsedError.data.errors,
            };
          }
        }

        throw new platformProxy.ActionError({
          type: 'unexpected_error',
          message: err instanceof Error ? err.message : 'An unexpected error occurred.',
        });
      }
    },
  });
}
