// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getWorkerInputSchema = z
  .object({
    worker_id: z
      .string()
      .describe('The Workday ID of the worker to retrieve. Example: "fa1a4057915f1010adcb915e0b120000"'),
  })
  .describe('Input parameters for retrieving a single Workday worker.');

const ResourceReferenceSchema = z.object({
  id: z.string().optional().describe('The Workday ID of the referenced resource.'),
  descriptor: z.string().optional().describe('A display descriptor for the referenced resource.'),
  href: z.string().optional().describe('A link to the referenced resource.'),
});

export const getWorkerOutputSchema = z
  .object({
    id: z.string().describe('The Workday ID of the worker.'),
    descriptor: z
      .string()
      .optional()
      .describe('A display descriptor for the worker (typically full name or worker ID).'),
    href: z.string().optional().describe('A link to the full worker resource.'),
    businessTitle: z.string().optional().describe('The business title for the worker.'),
    primaryWorkEmail: z.string().optional().describe('The primary work email address.'),
    primaryWorkPhone: z.string().optional().describe('The primary work phone number.'),
    primaryWorkAddressText: z.string().optional().describe('The primary work address as a text string.'),
    yearsOfService: z.string().optional().describe('The number of years of service.'),
    isManager: z.boolean().optional().describe('Whether the worker is a manager.'),
    externalID: z.string().optional().describe('The external ID for the worker.'),
    workerID: z.string().optional().describe('The employee or contingent worker ID.'),
    hireDate: z.string().optional().describe('The hire date for the worker.'),
    terminationDate: z.string().optional().describe('The termination date, if applicable.'),
    location: ResourceReferenceSchema.optional().describe("The worker's primary work location."),
    primarySupervisoryOrganization: ResourceReferenceSchema.optional().describe(
      'The primary supervisory organization for the worker.',
    ),
    workerType: ResourceReferenceSchema.optional().describe('The worker type (e.g., Employee, Contingent Worker).'),
    primaryJob: ResourceReferenceSchema.optional().describe("The worker's primary job."),
    supervisoryOrganizationsManaged: z
      .string()
      .optional()
      .describe("URL to the worker's managed supervisory organizations."),
  })
  .describe('A single worker record from Workday.');

const ProviderResponseSchema = z.object({
  id: z.string(),
  descriptor: z.string().optional(),
  href: z.string().optional(),
  businessTitle: z.string().optional(),
  primaryWorkEmail: z.string().optional(),
  primaryWorkPhone: z.string().optional(),
  primaryWorkAddressText: z.string().optional(),
  yearsOfService: z.string().optional(),
  isManager: z.boolean().optional(),
  externalID: z.string().optional(),
  workerID: z.string().optional(),
  hireDate: z.string().optional(),
  terminationDate: z.string().optional(),
  location: ResourceReferenceSchema.optional(),
  primarySupervisoryOrganization: ResourceReferenceSchema.optional(),
  workerType: ResourceReferenceSchema.optional(),
  primaryJob: ResourceReferenceSchema.optional(),
  supervisoryOrganizationsManaged: z.string().optional(),
});

export function getWorkerTool(proxy: PlatformProxy) {
  return createTool({
    id: 'workday_oauth_get_worker',
    description: "Get a single worker's record by id.",
    inputSchema: getWorkerInputSchema,
    outputSchema: getWorkerOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getWorkerOutputSchema>> => {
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

      // https://community.workday.com/sites/default/files/file-hosting/restapi/index.html
      const response = await platformProxy.get({
        endpoint: `common/v1/${encodeURIComponent(tenant)}/workers/${encodeURIComponent(input.worker_id)}`,
        retries: 3,
      });

      const providerWorker = ProviderResponseSchema.safeParse(response.data);
      if (!providerWorker.success) {
        throw new platformProxy.ActionError({
          type: 'invalid_response',
          message: 'Unexpected response shape from Workday API.',
          parse_error: providerWorker.error.message,
        });
      }

      const data = providerWorker.data;

      return {
        id: data.id,
        ...(data.descriptor !== undefined && { descriptor: data.descriptor }),
        ...(data.href !== undefined && { href: data.href }),
        ...(data.businessTitle !== undefined && { businessTitle: data.businessTitle }),
        ...(data.primaryWorkEmail !== undefined && { primaryWorkEmail: data.primaryWorkEmail }),
        ...(data.primaryWorkPhone !== undefined && { primaryWorkPhone: data.primaryWorkPhone }),
        ...(data.primaryWorkAddressText !== undefined && { primaryWorkAddressText: data.primaryWorkAddressText }),
        ...(data.yearsOfService !== undefined && { yearsOfService: data.yearsOfService }),
        ...(data.isManager !== undefined && { isManager: data.isManager }),
        ...(data.externalID !== undefined && { externalID: data.externalID }),
        ...(data.workerID !== undefined && { workerID: data.workerID }),
        ...(data.hireDate !== undefined && { hireDate: data.hireDate }),
        ...(data.terminationDate !== undefined && { terminationDate: data.terminationDate }),
        ...(data.location !== undefined && { location: data.location }),
        ...(data.primarySupervisoryOrganization !== undefined && {
          primarySupervisoryOrganization: data.primarySupervisoryOrganization,
        }),
        ...(data.workerType !== undefined && { workerType: data.workerType }),
        ...(data.primaryJob !== undefined && { primaryJob: data.primaryJob }),
        ...(data.supervisoryOrganizationsManaged !== undefined && {
          supervisoryOrganizationsManaged: data.supervisoryOrganizationsManaged,
        }),
      };
    },
  });
}
