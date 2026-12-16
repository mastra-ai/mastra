// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const listSupervisoryOrganizationsInputSchema = z
  .object({
    cursor: z
      .string()
      .regex(/^\d+$/, 'Cursor must be a non-negative integer.')
      .refine(value => Number.isSafeInteger(Number(value)), {
        message: 'Cursor must not exceed Number.MAX_SAFE_INTEGER.',
      })
      .optional()
      .describe('Pagination cursor from the previous response. Omit for the first page.'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe('Maximum number of supervisory organizations to return per page.'),
  })
  .describe('Input for listing supervisory organizations');

const SupervisoryOrganizationSchema = z.object({
  id: z.string().describe('Unique identifier of the supervisory organization.'),
  name: z.string().optional().describe('Display name of the supervisory organization.'),
});

export const listSupervisoryOrganizationsOutputSchema = z
  .object({
    items: z.array(SupervisoryOrganizationSchema).describe('List of supervisory organizations.'),
    nextCursor: z
      .string()
      .optional()
      .describe('Cursor to fetch the next page of results. Omitted when there are no more pages.'),
  })
  .describe('Output containing a paginated list of supervisory organizations');

export function listSupervisoryOrganizationsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'workday_oauth_list_supervisory_organizations',
    description: 'List supervisory organizations (Workday management-hierarchy org units)',
    inputSchema: listSupervisoryOrganizationsInputSchema,
    outputSchema: listSupervisoryOrganizationsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listSupervisoryOrganizationsOutputSchema>> => {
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
      const limit = input.limit ?? 20;

      // https://community.workday.com/api (official, gated)
      const response = await platformProxy.get({
        endpoint: `/common/v1/${encodeURIComponent(tenant)}/supervisoryOrganizations`,
        params: {
          ...(input.cursor !== undefined && { offset: input.cursor }),
          limit: String(limit),
        },
        retries: 3,
      });

      const ProviderResponseSchema = z.object({
        data: z.array(z.record(z.string(), z.unknown())).optional(),
        total: z.number().optional(),
      });

      const providerResponse = ProviderResponseSchema.parse(response.data);

      const ProviderItemSchema = z
        .object({
          id: z.string().min(1),
          name: z.string().optional().nullable(),
        })
        .passthrough();

      const items = (providerResponse.data || []).map(item => {
        const parsed = ProviderItemSchema.parse(item);
        return {
          id: parsed.id,
          ...(parsed.name != null && { name: parsed.name }),
        };
      });

      const currentOffset = input.cursor !== undefined ? parseInt(input.cursor, 10) : 0;
      const total = providerResponse.total ?? 0;
      const nextCursor =
        items.length > 0 && currentOffset + items.length < total ? String(currentOffset + items.length) : undefined;

      return {
        items,
        ...(nextCursor !== undefined && { nextCursor }),
      };
    },
  });
}
