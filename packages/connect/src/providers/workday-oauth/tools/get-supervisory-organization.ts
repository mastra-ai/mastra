// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getSupervisoryOrganizationInputSchema = z
  .object({
    id: z
      .string()
      .describe('The Workday identifier of the supervisory organization. Example: "36a6f7a8e1eb1000df0164ce90640000"'),
  })
  .describe('Input for retrieving a single supervisory organization by id.');

const ProviderOrganizationSchema = z.object({
  id: z.string().optional().nullable(),
  descriptor: z.string().optional().nullable(),
  href: z.string().optional().nullable(),
  code: z.string().optional().nullable(),
  name: z.string().optional().nullable(),
  workers: z.string().optional().nullable(),
  manager: z
    .object({
      id: z.string().optional().nullable(),
      descriptor: z.string().optional().nullable(),
      href: z.string().optional().nullable(),
    })
    .optional()
    .nullable(),
});

export const getSupervisoryOrganizationOutputSchema = z
  .object({
    id: z.string().describe('The unique identifier of the supervisory organization.'),
    descriptor: z.string().optional().describe('The display name of the organization. Omitted when empty.'),
    href: z.string().optional().describe('The canonical REST API URL for this organization.'),
    code: z.string().optional().describe('The organization code.'),
    name: z.string().optional().describe('The organization name, when available.'),
    workersUrl: z.string().optional().describe('URL to the workers sub-resource for this organization.'),
    manager: z
      .object({
        id: z.string().optional().describe('Identifier of the manager.'),
        descriptor: z.string().optional().describe('Display name of the manager.'),
        href: z.string().optional().describe('REST API URL of the manager.'),
      })
      .optional()
      .describe('The manager of this organization, when available.'),
  })
  .describe('Output schema for a single Workday supervisory organization.');

export function getSupervisoryOrganizationTool(proxy: PlatformProxy) {
  return createTool({
    id: 'workday_oauth_get_supervisory_organization',
    description: 'Get a single supervisory organization by id.',
    inputSchema: getSupervisoryOrganizationInputSchema,
    outputSchema: getSupervisoryOrganizationOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getSupervisoryOrganizationOutputSchema>> => {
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
        endpoint: `common/v1/${encodeURIComponent(tenant)}/supervisoryOrganizations/${encodeURIComponent(input.id)}`,
        retries: 3,
      });

      if (!response.data) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: 'Supervisory organization not found',
          id: input.id,
        });
      }

      const providerOrg = ProviderOrganizationSchema.parse(response.data);

      return {
        id: providerOrg.id ?? input.id,
        ...(providerOrg.descriptor && { descriptor: providerOrg.descriptor }),
        ...(providerOrg.href != null && { href: providerOrg.href }),
        ...(providerOrg.code != null && { code: providerOrg.code }),
        ...(providerOrg.name != null && { name: providerOrg.name }),
        ...(providerOrg.workers != null && { workersUrl: providerOrg.workers }),
        ...(providerOrg.manager != null && {
          manager: {
            ...(providerOrg.manager.id != null && { id: providerOrg.manager.id }),
            ...(providerOrg.manager.descriptor != null && { descriptor: providerOrg.manager.descriptor }),
            ...(providerOrg.manager.href != null && { href: providerOrg.manager.href }),
          },
        }),
      };
    },
  });
}
