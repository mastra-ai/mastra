// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const updateAccountInputSchema = z.object({
  id: z.string().describe('Account ID. Example: "93"'),
  syncToken: z.string().describe('Current SyncToken for optimistic locking. Example: "0"'),
  name: z.string().optional().describe('Account name. Example: "New Account Name"'),
  description: z.string().nullable().optional().describe('Account description. Example: "Description of the account"'),
  active: z.boolean().optional().describe('Whether the account is active'),
});

const ProviderAccountResponseSchema = z.object({
  Account: z.object({
    Id: z.string(),
    SyncToken: z.string(),
    Name: z.string().optional(),
    Description: z.string().nullable().optional(),
    Active: z.boolean().optional(),
    FullyQualifiedName: z.string().optional(),
    Classification: z.string().optional(),
    AccountType: z.string().optional(),
    AccountSubType: z.string().optional(),
    CurrencyRef: z
      .object({
        value: z.string(),
        name: z.string().optional(),
      })
      .optional(),
    CurrentBalance: z.number().optional(),
    CurrentBalanceWithSubAccounts: z.number().optional(),
    MetaData: z
      .object({
        CreateTime: z.string(),
        LastUpdatedTime: z.string(),
      })
      .optional(),
  }),
});

export const updateAccountOutputSchema = z.object({
  id: z.string(),
  syncToken: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
  active: z.boolean().optional(),
  fullyQualifiedName: z.string().optional(),
  classification: z.string().optional(),
  accountType: z.string().optional(),
  accountSubType: z.string().optional(),
  currencyCode: z.string().optional(),
  currentBalance: z.number().optional(),
  currentBalanceWithSubAccounts: z.number().optional(),
  createTime: z.string().optional(),
  lastUpdatedTime: z.string().optional(),
});

async function getCompany(platformProxy: PlatformProxy): Promise<string> {
  const connection = await platformProxy.getConnection();
  const realmId = connection.connection_config?.['realmId'];
  if (!realmId || typeof realmId !== 'string') {
    throw new platformProxy.ActionError({
      type: 'missing_realm_id',
      message: 'realmId not found in the connection configuration. Please reauthenticate to set the realmId',
    });
  }
  return realmId;
}

export function updateAccountTool(proxy: PlatformProxy) {
  return createTool({
    id: 'quickbooks_update_account',
    description: 'Update an account using its current SyncToken',
    inputSchema: updateAccountInputSchema,
    outputSchema: updateAccountOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof updateAccountOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const realmId = await getCompany(platformProxy);

      const requestBody: Record<string, unknown> = {
        Id: input.id,
        SyncToken: input.syncToken,
        sparse: true,
      };

      if (input.name !== undefined) {
        requestBody['Name'] = input.name;
      }
      if (input.description !== undefined) {
        requestBody['Description'] = input.description;
      }
      if (input.active !== undefined) {
        requestBody['Active'] = input.active;
      }

      // https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/account
      const response = await platformProxy.post({
        endpoint: `/v3/company/${encodeURIComponent(realmId)}/account`,
        data: requestBody,
        retries: 3,
      });

      if (!response.data) {
        throw new platformProxy.ActionError({
          type: 'api_error',
          message: 'No data returned from QuickBooks API',
          id: input.id,
        });
      }

      const parsed = ProviderAccountResponseSchema.safeParse(response.data);
      if (!parsed.success) {
        throw new platformProxy.ActionError({
          type: 'parse_error',
          message: 'Failed to parse account response',
          error: parsed.error.message,
        });
      }

      const account = parsed.data.Account;

      return {
        id: account.Id,
        syncToken: account.SyncToken,
        ...(account.Name !== undefined && { name: account.Name }),
        ...(account.Description !== undefined && account.Description !== null && { description: account.Description }),
        ...(account.Active !== undefined && { active: account.Active }),
        ...(account.FullyQualifiedName !== undefined && { fullyQualifiedName: account.FullyQualifiedName }),
        ...(account.Classification !== undefined && { classification: account.Classification }),
        ...(account.AccountType !== undefined && { accountType: account.AccountType }),
        ...(account.AccountSubType !== undefined && { accountSubType: account.AccountSubType }),
        ...(account.CurrencyRef !== undefined && { currencyCode: account.CurrencyRef.value }),
        ...(account.CurrentBalance !== undefined && { currentBalance: account.CurrentBalance }),
        ...(account.CurrentBalanceWithSubAccounts !== undefined && {
          currentBalanceWithSubAccounts: account.CurrentBalanceWithSubAccounts,
        }),
        ...(account.MetaData !== undefined && { createTime: account.MetaData.CreateTime }),
        ...(account.MetaData !== undefined && { lastUpdatedTime: account.MetaData.LastUpdatedTime }),
      };
    },
  });
}
