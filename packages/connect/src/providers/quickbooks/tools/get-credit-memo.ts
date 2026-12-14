// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getCreditMemoInputSchema = z.object({
  creditMemoId: z.string().describe('The unique identifier of the credit memo. Example: "123"'),
});

const ProviderCreditMemoSchema = z.object({
  Id: z.string(),
  DocNumber: z.string().optional(),
  TxnDate: z.string().optional(),
  PrivateNote: z.string().optional(),
  TotalAmt: z.number().optional(),
  Balance: z.number().optional(),
  Line: z.array(z.unknown()).optional(),
  CustomerRef: z
    .object({
      value: z.string(),
      name: z.string().optional(),
    })
    .optional(),
  BillEmail: z
    .object({
      Address: z.string().optional(),
    })
    .optional(),
  BillAddr: z.unknown().optional(),
  ShipAddr: z.unknown().optional(),
  ClassRef: z.unknown().optional(),
  DepositToAccountRef: z.unknown().optional(),
  PaymentMethodRef: z.unknown().optional(),
  PaymentType: z.string().optional(),
  CheckPayment: z.unknown().optional(),
  CreditCardPayment: z.unknown().optional(),
  PrintStatus: z.string().optional(),
  EmailStatus: z.string().optional(),
  DeliveryInfo: z.unknown().optional(),
  ShipDate: z.string().optional(),
  TrackingNum: z.string().optional(),
  GlobalTaxCalculation: z.string().optional(),
  TotalTax: z.number().optional(),
  TransactionLocationType: z.string().optional(),
  ApplyTaxAfterDiscount: z.boolean().optional(),
  TaxExemptionRef: z.unknown().optional(),
  Memo: z.string().optional(),
  MetaData: z
    .object({
      CreateTime: z.string().optional(),
      LastUpdatedTime: z.string().optional(),
    })
    .optional(),
  Status: z.string().optional(),
  TaxDetails: z.unknown().optional(),
  RecurringInfo: z.unknown().optional(),
  domain: z.string().optional(),
  sparse: z.boolean().optional(),
});

export const getCreditMemoOutputSchema = z.object({
  id: z.string().describe('The unique identifier of the credit memo'),
  docNumber: z.string().optional().describe('The document number'),
  txnDate: z.string().optional().describe('The transaction date'),
  privateNote: z.string().optional().describe('Private note'),
  totalAmount: z.number().optional().describe('The total amount of the credit memo'),
  balance: z.number().optional().describe('The remaining balance'),
  status: z.string().optional().describe('The status of the credit memo (e.g., Pending, Paid, Voided)'),
  customerId: z.string().optional().describe('Customer reference ID'),
  customerName: z.string().optional().describe('Customer reference name'),
  memo: z.string().optional().describe('Public memo'),
  createdTime: z.string().optional().describe('When the credit memo was created'),
  lastUpdatedTime: z.string().optional().describe('When the credit memo was last updated'),
});

export function getCreditMemoTool(proxy: PlatformProxy) {
  return createTool({
    id: 'quickbooks_get_credit_memo',
    description: 'Retrieve a QuickBooks credit memo by ID.',
    inputSchema: getCreditMemoInputSchema,
    outputSchema: getCreditMemoOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getCreditMemoOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const connection = await platformProxy.getConnection();
      const realmId = connection.connection_config?.['realmId'];
      if (typeof realmId !== 'string' || !realmId) {
        throw new platformProxy.ActionError({
          type: 'missing_realm_id',
          message: 'realmId not found in the connection configuration. Please reauthenticate to set the realmId',
        });
      }

      // https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/creditmemo
      const response = await platformProxy.get({
        endpoint: `/v3/company/${encodeURIComponent(realmId)}/creditmemo/${encodeURIComponent(input.creditMemoId)}`,
        retries: 3,
      });

      if (!response.data || (typeof response.data === 'object' && 'Fault' in response.data)) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: `Credit memo with ID '${input.creditMemoId}' not found`,
          creditMemoId: input.creditMemoId,
        });
      }

      // QuickBooks wraps the response in a CreditMemo key
      const ResponseSchema = z.object({
        CreditMemo: ProviderCreditMemoSchema,
      });

      const parsed = ResponseSchema.parse(response.data);
      const creditMemo = parsed.CreditMemo;

      return {
        id: creditMemo.Id,
        ...(creditMemo.DocNumber !== undefined && { docNumber: creditMemo.DocNumber }),
        ...(creditMemo.TxnDate !== undefined && { txnDate: creditMemo.TxnDate }),
        ...(creditMemo.PrivateNote !== undefined && { privateNote: creditMemo.PrivateNote }),
        ...(creditMemo.TotalAmt !== undefined && { totalAmount: creditMemo.TotalAmt }),
        ...(creditMemo.Balance !== undefined && { balance: creditMemo.Balance }),
        ...(creditMemo.Status !== undefined && { status: creditMemo.Status }),
        ...(creditMemo.CustomerRef?.value !== undefined && { customerId: creditMemo.CustomerRef.value }),
        ...(creditMemo.CustomerRef?.name !== undefined && { customerName: creditMemo.CustomerRef.name }),
        ...(creditMemo.Memo !== undefined && { memo: creditMemo.Memo }),
        ...(creditMemo.MetaData?.CreateTime !== undefined && { createdTime: creditMemo.MetaData.CreateTime }),
        ...(creditMemo.MetaData?.LastUpdatedTime !== undefined && {
          lastUpdatedTime: creditMemo.MetaData.LastUpdatedTime,
        }),
      };
    },
  });
}
