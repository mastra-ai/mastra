// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy, PlatformProxyRequest } from '../../../runtime/platform-proxy.js';

export const listWorkerAbsenceBalancesInputSchema = z
  .object({
    workerId: z.string().describe('Workday ID of the worker whose absence balances to list. Example: "123456789"'),
  })
  .describe("Input for listing a worker's absence/PTO plan balances.");

const ProviderReferenceSchema = z.object({
  id: z.string().optional(),
  descriptor: z.string().optional(),
});

const ProviderBalanceItemSchema = z.object({
  unit: ProviderReferenceSchema.optional(),
  category: ProviderReferenceSchema.optional(),
  worker: ProviderReferenceSchema.optional(),
  effectiveDate: z.string().optional(),
  quantity: z.union([z.string(), z.number()]).optional(),
  absencePlan: ProviderReferenceSchema.optional(),
});

const ProviderCollectionSchema = z.object({
  data: z.array(z.unknown()).optional(),
  total: z.number().optional(),
});

const BalanceSchema = z.object({
  id: z.string().describe('Workday ID of the absence balance record.'),
  planId: z.string().optional().describe('Workday ID of the absence plan.'),
  planName: z.string().optional().describe('Name of the absence plan, e.g. "PTO" or "Sick Leave".'),
  category: z
    .string()
    .optional()
    .describe('Category of the absence plan, e.g. "Time Off Plan" or "Leave of Absence Type".'),
  balance: z.number().optional().describe('Current available balance.'),
  unit: z.string().optional().describe('Unit of measure, e.g. "Hours" or "Days".'),
  effectiveDate: z.string().optional().describe('Date the balance was calculated, in yyyy-mm-dd format.'),
});

export const listWorkerAbsenceBalancesOutputSchema = z
  .object({
    balances: z.array(BalanceSchema).describe('List of current absence/PTO plan balances for the worker.'),
  })
  .describe("Output containing a list of a worker's current absence/PTO plan balances.");

export function listWorkerAbsenceBalancesTool(proxy: PlatformProxy) {
  return createTool({
    id: 'workday_oauth_list_worker_absence_balances',
    description: "List a worker's current absence/PTO plan balances",
    inputSchema: listWorkerAbsenceBalancesInputSchema,
    outputSchema: listWorkerAbsenceBalancesOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listWorkerAbsenceBalancesOutputSchema>> => {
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

      const config: PlatformProxyRequest = {
        // https://community.workday.com/sites/default/files/file-hosting/restapi/index.html
        endpoint: `absenceManagement/v4/${encodeURIComponent(tenant)}/balances`,
        params: {
          worker: input.workerId,
        },
        retries: 3,
      };

      const response = await platformProxy.get(config);

      const responseData: unknown = response.data;

      if (responseData === undefined || responseData === null) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: 'No absence balance data returned for the worker.',
          workerId: input.workerId,
        });
      }

      let rawItems: unknown[];
      if (Array.isArray(responseData)) {
        rawItems = responseData;
      } else {
        const parsedCollection = ProviderCollectionSchema.safeParse(responseData);
        if (!parsedCollection.success || !Array.isArray(parsedCollection.data.data)) {
          throw new platformProxy.ActionError({
            type: 'invalid_response',
            message: 'Unexpected response shape from Workday API.',
            workerId: input.workerId,
          });
        }
        rawItems = parsedCollection.data.data;
      }

      const balances: z.infer<typeof BalanceSchema>[] = [];

      for (const item of rawItems) {
        const parsed = ProviderBalanceItemSchema.safeParse(item);
        if (!parsed.success) {
          continue;
        }

        const raw = parsed.data;
        if (!raw.absencePlan?.id) {
          continue;
        }

        const balanceValue = typeof raw.quantity === 'string' ? parseFloat(raw.quantity) : raw.quantity;

        balances.push({
          id: raw.absencePlan.id,
          ...(raw.absencePlan.id !== undefined && { planId: raw.absencePlan.id }),
          ...(raw.absencePlan.descriptor !== undefined && { planName: raw.absencePlan.descriptor }),
          ...(raw.category?.descriptor !== undefined && { category: raw.category.descriptor }),
          ...(balanceValue !== undefined && !Number.isNaN(balanceValue) && { balance: balanceValue }),
          ...(raw.unit?.descriptor !== undefined && { unit: raw.unit.descriptor }),
          ...(raw.effectiveDate !== undefined && { effectiveDate: raw.effectiveDate }),
        });
      }

      return { balances };
    },
  });
}
