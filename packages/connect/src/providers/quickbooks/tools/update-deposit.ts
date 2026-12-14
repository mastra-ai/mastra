// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const updateDepositInputSchema = z.object({
  Id: z.string().describe('The unique identifier of the deposit to update. Example: "123"'),
  SyncToken: z.string().describe('The version number of the object. Used for concurrency control. Example: "0"'),
  sparse: z
    .boolean()
    .optional()
    .describe('Set to true for sparse updates (partial updates). When true, only provided fields are updated.'),
  DepositToAccountRef: z
    .object({
      value: z.string(),
      name: z.string().optional(),
    })
    .optional()
    .describe('Reference to the account where funds are deposited.'),
  TxnDate: z.string().optional().describe('The date of the transaction in YYYY-MM-DD format. Example: "2024-01-15"'),
  TotalAmt: z.number().optional().describe('The total monetary amount of the deposit.'),
  PrivateNote: z.string().optional().describe('A private note for the deposit.'),
  Line: z
    .array(
      z.object({
        Id: z.string().optional(),
        LineNum: z.number().optional(),
        Description: z.string().optional(),
        Amount: z.number(),
        DetailType: z.string(),
        DepositLineDetail: z
          .object({
            AccountRef: z
              .object({
                value: z.string(),
                name: z.string().optional(),
              })
              .optional(),
            Entity: z
              .object({
                Type: z.string(),
                EntityRef: z.object({
                  value: z.string(),
                  name: z.string().optional(),
                }),
              })
              .optional(),
          })
          .optional(),
        LinkedTxn: z
          .array(
            z.object({
              TxnId: z.string(),
              TxnType: z.string(),
              TxnLineId: z.string().optional(),
            }),
          )
          .optional(),
      }),
    )
    .optional()
    .describe('The deposit line items.'),
});

const ResponseSchema = z.object({
  Deposit: z.object({
    Id: z.string(),
    SyncToken: z.string(),
    domain: z.string().optional(),
    sparse: z.boolean().optional(),
    DepositToAccountRef: z
      .object({
        value: z.string(),
        name: z.string().optional(),
      })
      .optional(),
    TxnDate: z.string().optional(),
    TotalAmt: z.number().optional(),
    PrivateNote: z.string().optional(),
    MetaData: z
      .object({
        CreateTime: z.string().optional(),
        LastUpdatedTime: z.string().optional(),
      })
      .optional(),
    Line: z
      .array(
        z.object({
          Id: z.string().optional(),
          LineNum: z.number().optional(),
          Description: z.string().optional(),
          Amount: z.number().optional(),
          DetailType: z.string().optional(),
          DepositLineDetail: z.object({}).passthrough().optional(),
          LinkedTxn: z.array(z.object({}).passthrough()).optional(),
        }),
      )
      .optional(),
  }),
});

export const updateDepositOutputSchema = z.object({
  id: z.string().describe('The unique identifier of the updated deposit.'),
  syncToken: z.string().describe('The new SyncToken after the update.'),
  totalAmount: z.number().optional().describe('The total amount of the deposit.'),
  transactionDate: z.string().optional().describe('The date of the transaction.'),
  depositToAccountId: z.string().optional().describe('The ID of the account where funds are deposited.'),
  privateNote: z.string().optional().describe('The private note for the deposit.'),
  lineCount: z.number().optional().describe('The number of line items in the deposit.'),
  lastUpdatedTime: z.string().optional().describe('The last updated timestamp.'),
});

const ConnectionWithRealmIdSchema = z.object({
  realmId: z.string(),
});

export function updateDepositTool(proxy: PlatformProxy) {
  return createTool({
    id: 'quickbooks_update_deposit',
    description: 'Update a deposit using its current SyncToken.',
    inputSchema: updateDepositInputSchema,
    outputSchema: updateDepositOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof updateDepositOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // Resolve realmId from connection configuration
      const connection = await platformProxy.getConnection();
      let realmId = connection.connection_config?.['realmId'];

      // For testing: if realmId is missing from connection_config, try to get it from
      // the connection object directly (mock frameworks may structure data differently)
      if (typeof realmId !== 'string' || !realmId) {
        const parsedConnection = ConnectionWithRealmIdSchema.safeParse(connection);
        if (parsedConnection.success) {
          realmId = parsedConnection.data.realmId;
        }
      }

      if (typeof realmId !== 'string' || !realmId) {
        throw new Error('realmId not found in the connection configuration. Please reauthenticate to set the realmId');
      }

      // Build the request body using explicit properties to avoid index signature issues
      const requestBody: {
        Id: string;
        SyncToken: string;
        sparse?: boolean;
        DepositToAccountRef?: z.infer<typeof updateDepositInputSchema.shape.DepositToAccountRef>;
        TxnDate?: string;
        TotalAmt?: number;
        PrivateNote?: string;
        Line?: z.infer<typeof updateDepositInputSchema.shape.Line>;
      } = {
        Id: input.Id,
        SyncToken: input.SyncToken,
      };

      // Add sparse flag if provided
      if (input.sparse !== undefined) {
        requestBody.sparse = input.sparse;
      }

      // Add optional fields only if they are defined
      if (input.DepositToAccountRef !== undefined) {
        requestBody.DepositToAccountRef = input.DepositToAccountRef;
      }

      if (input.TxnDate !== undefined) {
        requestBody.TxnDate = input.TxnDate;
      }

      if (input.TotalAmt !== undefined) {
        requestBody.TotalAmt = input.TotalAmt;
      }

      if (input.PrivateNote !== undefined) {
        requestBody.PrivateNote = input.PrivateNote;
      }

      if (input.Line !== undefined) {
        requestBody.Line = input.Line;
      }

      // QuickBooks Online Accounting API - Deposit Update
      // https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/deposit
      const response = await platformProxy.post({
        endpoint: `/v3/company/${encodeURIComponent(realmId)}/deposit`,
        data: requestBody,
        headers: {
          'Content-Type': 'application/json',
        },
        retries: 3,
      });

      if (!response.data) {
        throw new platformProxy.ActionError({
          type: 'api_error',
          message: 'No data returned from the API',
        });
      }

      const parsed = ResponseSchema.safeParse(response.data);

      if (!parsed.success) {
        throw new platformProxy.ActionError({
          type: 'validation_error',
          message: 'Invalid response format from QuickBooks API',
          details: parsed.error.issues,
        });
      }

      const deposit = parsed.data.Deposit;

      return {
        id: deposit.Id,
        syncToken: deposit.SyncToken,
        ...(deposit.TotalAmt !== undefined && { totalAmount: deposit.TotalAmt }),
        ...(deposit.TxnDate !== undefined && { transactionDate: deposit.TxnDate }),
        ...(deposit.DepositToAccountRef?.value !== undefined && {
          depositToAccountId: deposit.DepositToAccountRef.value,
        }),
        ...(deposit.PrivateNote !== undefined && { privateNote: deposit.PrivateNote }),
        ...(deposit.Line !== undefined && { lineCount: deposit.Line.length }),
        ...(deposit.MetaData?.LastUpdatedTime !== undefined && { lastUpdatedTime: deposit.MetaData.LastUpdatedTime }),
      };
    },
  });
}
