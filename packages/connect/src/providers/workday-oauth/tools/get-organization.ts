// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getOrganizationInputSchema = z
  .object({
    id: z.string().describe('Workday organization ID. Example: "ORG-123"'),
  })
  .describe('Input for retrieving a single Workday organization by ID');

const ProviderOrganizationSchema = z
  .object({
    id: z.string().optional(),
    descriptor: z.string().optional().nullable(),
    href: z.string().optional().nullable(),
  })
  .passthrough();

export const getOrganizationOutputSchema = z
  .object({
    id: z.string().describe('Unique identifier for the organization'),
    descriptor: z.string().optional().describe('Human-readable descriptor of the organization'),
    href: z.string().optional().describe('API URL for the organization resource'),
  })
  .describe('A single Workday organization record');

export function getOrganizationTool(proxy: PlatformProxy) {
  return createTool({
    id: 'workday_oauth_get_organization',
    description: 'Get a single organization by id',
    inputSchema: getOrganizationInputSchema,
    outputSchema: getOrganizationOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getOrganizationOutputSchema>> => {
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
        // https://community.workday.com/api
        endpoint: `/common/v1/${encodeURIComponent(tenant)}/organizations/${encodeURIComponent(input.id)}`,
        retries: 3,
      });

      if (!response.data) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: 'Organization not found',
          id: input.id,
        });
      }

      const org = ProviderOrganizationSchema.parse(response.data);

      return {
        id: org.id ?? input.id,
        ...(org.descriptor != null && { descriptor: org.descriptor }),
        ...(org.href != null && { href: org.href }),
      };
    },
  });
}
