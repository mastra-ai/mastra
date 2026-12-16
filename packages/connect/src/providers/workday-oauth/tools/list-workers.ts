// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

const ResourceReferenceSchema = z.object({
  id: z.string().optional(),
  descriptor: z.string().optional(),
  href: z.string().optional(),
});

const ProviderWorkerSchema = z.object({
  id: z.string(),
  descriptor: z.string().optional(),
  href: z.string().optional(),
  primaryWorkEmail: z.string().optional(),
  primaryWorkPhone: z.string().optional(),
  isManager: z.boolean().optional(),
  businessTitle: z.string().optional(),
  primarySupervisoryOrganization: ResourceReferenceSchema.optional(),
});

export const listWorkersInputSchema = z
  .object({
    cursor: z.string().optional().describe('Pagination cursor from the previous response. Omit for the first page.'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe('Maximum number of workers to return per page. Default is 20, maximum is 100.'),
    search: z.string().optional().describe('Case-insensitive search string to filter workers by name.'),
  })
  .describe('Input parameters for listing Workday worker records.');

const WorkerSchema = z
  .object({
    id: z.string().describe('The Workday ID of the worker.'),
    descriptor: z.string().optional().describe('Display descriptor for the worker, typically the full name.'),
    href: z.string().optional().describe('URL to the full worker resource.'),
    primaryWorkEmail: z.string().optional().describe('Primary work email address of the worker.'),
    primaryWorkPhone: z.string().optional().describe('Primary work phone number of the worker.'),
    isManager: z.boolean().optional().describe('Whether the worker holds a manager position.'),
    businessTitle: z.string().optional().describe('Business title of the worker.'),
    primarySupervisoryOrganization: z
      .object({
        id: z.string().optional().describe('Workday ID of the supervisory organization.'),
        descriptor: z.string().optional().describe('Display descriptor of the supervisory organization.'),
        href: z.string().optional().describe('URL to the supervisory organization resource.'),
      })
      .optional()
      .describe('Primary supervisory organization of the worker.'),
  })
  .describe('A single Workday worker record.');

export const listWorkersOutputSchema = z
  .object({
    items: z.array(WorkerSchema).describe('Array of worker records.'),
    total: z.number().optional().describe('Total number of workers available across all pages.'),
    nextCursor: z
      .string()
      .optional()
      .describe('Cursor to pass for the next page of results. Omit if there are no more pages.'),
  })
  .describe('Output of the list workers action, containing paginated worker records.');

export function listWorkersTool(proxy: PlatformProxy) {
  return createTool({
    id: 'workday_oauth_list_workers',
    description: 'List worker (employee/contingent worker) records.',
    inputSchema: listWorkersInputSchema,
    outputSchema: listWorkersOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listWorkersOutputSchema>> => {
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

      let offset = 0;
      if (input.cursor !== undefined) {
        const parsed = Number(input.cursor);
        if (!Number.isFinite(parsed) || parsed < 0 || !Number.isInteger(parsed)) {
          throw new platformProxy.ActionError({
            type: 'invalid_cursor',
            message: 'Cursor must be a non-negative integer.',
          });
        }
        offset = parsed;
      }

      // https://community.workday.com/sites/default/files/file-hosting/restapi/index.html
      const response = await platformProxy.get({
        endpoint: `/common/v1/${encodeURIComponent(tenant)}/workers`,
        params: {
          limit: String(limit),
          offset: String(offset),
          ...(input.search !== undefined && { search: input.search }),
        },
        retries: 3,
      });

      const providerResponse = z
        .object({
          data: z.array(ProviderWorkerSchema).optional(),
          total: z.number().optional(),
        })
        .parse(response.data);

      const items = (providerResponse.data ?? []).map(worker => ({
        id: worker.id,
        ...(worker.descriptor !== undefined && { descriptor: worker.descriptor }),
        ...(worker.href !== undefined && { href: worker.href }),
        ...(worker.primaryWorkEmail !== undefined && { primaryWorkEmail: worker.primaryWorkEmail }),
        ...(worker.primaryWorkPhone !== undefined && { primaryWorkPhone: worker.primaryWorkPhone }),
        ...(worker.isManager !== undefined && { isManager: worker.isManager }),
        ...(worker.businessTitle !== undefined && { businessTitle: worker.businessTitle }),
        ...(worker.primarySupervisoryOrganization !== undefined && {
          primarySupervisoryOrganization: {
            ...(worker.primarySupervisoryOrganization.id !== undefined && {
              id: worker.primarySupervisoryOrganization.id,
            }),
            ...(worker.primarySupervisoryOrganization.descriptor !== undefined && {
              descriptor: worker.primarySupervisoryOrganization.descriptor,
            }),
            ...(worker.primarySupervisoryOrganization.href !== undefined && {
              href: worker.primarySupervisoryOrganization.href,
            }),
          },
        }),
      }));

      const total = providerResponse.total ?? items.length;
      const nextOffset = offset + items.length;
      const nextCursor = items.length > 0 && nextOffset < total ? String(nextOffset) : undefined;

      return {
        items,
        total,
        ...(nextCursor !== undefined && { nextCursor }),
      };
    },
  });
}
