// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const listFlowProspectsInputSchema = z.object({
  crmProspectsIds: z
    .array(z.string())
    .optional()
    .describe('CRM IDs of the prospects to list assigned flows for. Example: ["a5V1Q00A120DP4CVAW"]'),
  flowInstanceIds: z
    .array(z.string())
    .optional()
    .describe('Assigned flow instance IDs to filter by. Example: ["234599484848423"]'),
});

const ProviderProspectSchema = z.object({
  flowId: z.string().nullish(),
  flowName: z.string().nullish(),
  crmProspectId: z.string().nullish(),
  flowInstanceId: z.string().nullish(),
  flowInstanceOwnerEmail: z.string().nullish(),
  flowInstanceOwnerFullName: z.string().nullish(),
  flowInstanceCreateDate: z.string().nullish(),
  flowInstanceStatus: z.string().nullish(),
  workspaceId: z.string().nullish(),
  exclusive: z.boolean().nullish(),
});

const ProviderResponseSchema = z.object({
  requestId: z.string().optional(),
  prospectsAssigned: z.array(ProviderProspectSchema).nullish(),
});

const ProspectOutputSchema = z.object({
  flowId: z.string().nullish(),
  flowName: z.string().nullish(),
  crmProspectId: z.string().nullish(),
  flowInstanceId: z.string().nullish(),
  flowInstanceOwnerEmail: z.string().nullish(),
  flowInstanceOwnerFullName: z.string().nullish(),
  flowInstanceCreateDate: z.string().nullish(),
  flowInstanceStatus: z.string().nullish(),
  workspaceId: z.string().nullish(),
  exclusive: z.boolean().nullish(),
});

export const listFlowProspectsOutputSchema = z.object({
  items: z.array(ProspectOutputSchema).nullable(),
});

export function listFlowProspectsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_list_flow_prospects',
    description: 'List prospects and their current flow assignment status.',
    inputSchema: listFlowProspectsInputSchema,
    outputSchema: listFlowProspectsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listFlowProspectsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      if (!input.crmProspectsIds && !input.flowInstanceIds) {
        throw new platformProxy.ActionError({
          type: 'invalid_input',
          message: 'Either crmProspectsIds or flowInstanceIds must be provided.',
        });
      }

      const body: Record<string, unknown> = {};
      if (input.crmProspectsIds !== undefined) {
        body['crmProspectsIds'] = input.crmProspectsIds;
      }
      if (input.flowInstanceIds !== undefined) {
        body['flowInstanceIds'] = input.flowInstanceIds;
      }

      // https://gong.app.gong.io/settings/api/documentation#post-/v2/flows/prospects
      const response = await platformProxy.post({
        endpoint: '/v2/flows/prospects',
        data: body,
        retries: 3,
      });

      const providerData = ProviderResponseSchema.parse(response.data);
      const prospectsAssigned = providerData.prospectsAssigned ?? [];

      return {
        items: prospectsAssigned.map(prospect => ({
          ...(prospect.flowId !== undefined && { flowId: prospect.flowId }),
          ...(prospect.flowName !== undefined && { flowName: prospect.flowName }),
          ...(prospect.crmProspectId !== undefined && { crmProspectId: prospect.crmProspectId }),
          ...(prospect.flowInstanceId !== undefined && { flowInstanceId: prospect.flowInstanceId }),
          ...(prospect.flowInstanceOwnerEmail !== undefined && {
            flowInstanceOwnerEmail: prospect.flowInstanceOwnerEmail,
          }),
          ...(prospect.flowInstanceOwnerFullName !== undefined && {
            flowInstanceOwnerFullName: prospect.flowInstanceOwnerFullName,
          }),
          ...(prospect.flowInstanceCreateDate !== undefined && {
            flowInstanceCreateDate: prospect.flowInstanceCreateDate,
          }),
          ...(prospect.flowInstanceStatus !== undefined && { flowInstanceStatus: prospect.flowInstanceStatus }),
          ...(prospect.workspaceId !== undefined && { workspaceId: prospect.workspaceId }),
          ...(prospect.exclusive !== undefined && { exclusive: prospect.exclusive }),
        })),
      };
    },
  });
}
