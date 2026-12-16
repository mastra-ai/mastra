// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getCustomObjectDefinitionInputSchema = z
  .object({
    id: z.string().describe('Unique identifier of the custom object definition to retrieve.'),
  })
  .describe('Input for retrieving a single custom object definition by its unique identifier.');

const ProviderBusinessObjectSchema = z.object({
  id: z.string(),
  descriptor: z.string().optional().nullable(),
});

const ProviderCustomObjectDefinitionSchema = z.object({
  id: z.string(),
  descriptor: z.string().optional().nullable(),
  active: z.boolean().optional().nullable(),
  multiInstance: z.boolean().optional().nullable(),
  customObjectName: z.string().optional().nullable(),
  customObjectAlias: z.string().optional().nullable(),
  businessObject: ProviderBusinessObjectSchema.optional().nullable(),
});

const BusinessObjectSchema = z.object({
  id: z.string().describe('Unique identifier of the business object this custom object extends.'),
  descriptor: z.string().describe('Display name of the business object type.').optional(),
});

export const getCustomObjectDefinitionOutputSchema = z
  .object({
    id: z.string().describe('Unique identifier for the custom object definition.'),
    descriptor: z.string().describe('Display name of the custom object type.').optional(),
    active: z.boolean().describe('Whether the custom object definition is active.').optional(),
    multiInstance: z
      .boolean()
      .describe('Whether multiple instances of this custom object are allowed per parent object.')
      .optional(),
    customObjectName: z.string().describe('The API name of the custom object type.').optional(),
    customObjectAlias: z
      .string()
      .describe('The web service alias used to reference this custom object in API requests.')
      .optional(),
    businessObject: BusinessObjectSchema.describe(
      'The standard Workday business object this custom object extends.',
    ).optional(),
  })
  .describe('Output containing the details of a single custom object definition.');

export function getCustomObjectDefinitionTool(proxy: PlatformProxy) {
  return createTool({
    id: 'workday_oauth_get_custom_object_definition',
    description: 'Get a single custom object definition by id.',
    inputSchema: getCustomObjectDefinitionInputSchema,
    outputSchema: getCustomObjectDefinitionOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getCustomObjectDefinitionOutputSchema>> => {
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
        // https://developer.workday.com/documentation/izr1621310982493/CustomObjectMultiInstanceRESTAPIs
        endpoint: `v1/${encodeURIComponent(tenant)}/customObjectDefinitions/${encodeURIComponent(input.id)}`,
        retries: 3,
      });

      if (!response.data) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: 'Custom object definition not found.',
          id: input.id,
        });
      }

      const providerResult = ProviderCustomObjectDefinitionSchema.safeParse(response.data);
      if (!providerResult.success) {
        throw new platformProxy.ActionError({
          type: 'invalid_response',
          message: 'Unexpected response shape from Workday API.',
          details: providerResult.error.message,
        });
      }
      const providerData = providerResult.data;

      return {
        id: providerData.id,
        ...(providerData.descriptor != null && { descriptor: providerData.descriptor }),
        ...(providerData.active != null && { active: providerData.active }),
        ...(providerData.multiInstance != null && { multiInstance: providerData.multiInstance }),
        ...(providerData.customObjectName != null && { customObjectName: providerData.customObjectName }),
        ...(providerData.customObjectAlias != null && { customObjectAlias: providerData.customObjectAlias }),
        ...(providerData.businessObject != null && {
          businessObject: {
            id: providerData.businessObject.id,
            ...(providerData.businessObject.descriptor != null && {
              descriptor: providerData.businessObject.descriptor,
            }),
          },
        }),
      };
    },
  });
}
