// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const listOrganizationsInputSchema = z
  .object({
    limit: z.number().int().min(1).max(100).optional().describe('Maximum number of organizations to return.'),
    offset: z.number().int().min(0).optional().describe('Zero-based index of the first organization to return.'),
  })
  .describe('Input for listing Workday organizations.');

const OrganizationSchema = z.record(z.string(), z.unknown());

export const listOrganizationsOutputSchema = z
  .object({
    organizations: z.array(OrganizationSchema).describe('List of organization objects returned by Workday.'),
    next_offset: z.number().optional().describe('Offset for the next page if more results are available.'),
  })
  .describe('Output for listing Workday organizations.');

export function listOrganizationsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'workday_oauth_list_organizations',
    description: 'List organizations (cost centers, companies, regions, etc.).',
    inputSchema: listOrganizationsInputSchema,
    outputSchema: listOrganizationsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listOrganizationsOutputSchema>> => {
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
        endpoint: `/common/v1/${encodeURIComponent(tenant)}/organizations`,
        params: {
          ...(input.limit !== undefined && { limit: String(input.limit) }),
          ...(input.offset !== undefined && { offset: String(input.offset) }),
        },
        retries: 3,
      });

      const ProviderResponseSchema = z.object({
        data: z.array(OrganizationSchema),
        total: z.number(),
      });
      const parsedResponse = ProviderResponseSchema.safeParse(response.data);
      if (!parsedResponse.success) {
        throw new platformProxy.ActionError({
          type: 'invalid_response',
          message: 'Unexpected response from Workday API.',
        });
      }

      const organizations = parsedResponse.data.data;
      const total = parsedResponse.data.total;
      const currentOffset = input.offset ?? 0;
      const nextOffset =
        currentOffset + organizations.length < total ? currentOffset + organizations.length : undefined;

      return {
        organizations,
        ...(nextOffset !== undefined && { next_offset: nextOffset }),
      };
    },
  });
}
