// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

const RefSchema = z.object({
  value: z.string(),
  name: z.string().optional(),
});

const SalesItemLineDetailSchema = z.object({
  ItemRef: RefSchema,
  UnitPrice: z.number().optional(),
  Qty: z.number().optional(),
  TaxCodeRef: RefSchema.optional(),
});

const LineSchema = z.object({
  Amount: z.number(),
  DetailType: z.string(),
  Description: z.string().optional(),
  SalesItemLineDetail: SalesItemLineDetailSchema.optional(),
});

export const createCreditMemoInputSchema = z.object({
  CustomerRef: RefSchema,
  Line: z.array(LineSchema),
  TxnDate: z.string().optional(),
  DocNumber: z.string().optional(),
  PrivateNote: z.string().optional(),
  CustomerMemo: z
    .object({
      value: z.string(),
    })
    .optional(),
  BillEmail: z
    .object({
      Address: z.string(),
    })
    .optional(),
  CurrencyRef: RefSchema.optional(),
  ProjectRef: RefSchema.optional(),
});

const MetaDataSchema = z.object({
  CreateTime: z.string(),
  LastUpdatedTime: z.string(),
});

const CreditMemoLineSchema = z.object({
  Id: z.string().optional(),
  LineNum: z.number().optional(),
  Description: z.string().optional(),
  Amount: z.number(),
  DetailType: z.string(),
  SalesItemLineDetail: SalesItemLineDetailSchema.optional(),
});

export const createCreditMemoOutputSchema = z.object({
  Id: z.string(),
  SyncToken: z.string(),
  MetaData: MetaDataSchema,
  DocNumber: z.string().optional(),
  TxnDate: z.string(),
  PrivateNote: z.string().optional(),
  Line: z.array(CreditMemoLineSchema),
  CustomerRef: RefSchema,
  CustomerMemo: z
    .object({
      value: z.string(),
    })
    .optional(),
  TotalAmt: z.number(),
  RemainingCredit: z.number().optional(),
  Balance: z.number().optional(),
});

async function getCompany(platformProxy: PlatformProxy): Promise<string> {
  const connection = await platformProxy.getConnection();
  const realmId = connection.connection_config?.['realmId'];
  if (!realmId || typeof realmId !== 'string') {
    throw new platformProxy.ActionError({
      type: 'missing_realm_id',
      message: 'realmId not found in the connection configuration. Please reauthenticate to set the realmId.',
    });
  }
  return realmId;
}

const ApiResponseSchema = z.object({
  CreditMemo: createCreditMemoOutputSchema,
});

export function createCreditMemoTool(proxy: PlatformProxy) {
  return createTool({
    id: 'quickbooks_create_credit_memo',
    description: 'Create a QuickBooks credit memo.',
    inputSchema: createCreditMemoInputSchema,
    outputSchema: createCreditMemoOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof createCreditMemoOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const realmId = await getCompany(platformProxy);

      // https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/creditmemo
      const response = await platformProxy.post({
        endpoint: `/v3/company/${encodeURIComponent(realmId)}/creditmemo`,
        data: input,
        retries: 3,
      });

      if (!response.data) {
        throw new platformProxy.ActionError({
          type: 'api_error',
          message: 'No data returned from QuickBooks API',
        });
      }

      const parsed = ApiResponseSchema.parse(response.data);
      return parsed.CreditMemo;
    },
  });
}
