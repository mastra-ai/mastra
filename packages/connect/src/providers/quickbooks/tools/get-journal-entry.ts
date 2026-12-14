// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getJournalEntryInputSchema = z.object({
  id: z.string().describe('Journal Entry ID. Example: "123"'),
});

export const getJournalEntryOutputSchema = z.object({
  id: z.string(),
  line: z
    .array(
      z.object({
        id: z.string().optional(),
        description: z.string().optional(),
        amount: z.number(),
        detailType: z.string(),
        postingType: z.enum(['Debit', 'Credit']).or(z.string()),
        accountRefValue: z.string(),
        accountRefName: z.string().optional(),
      }),
    )
    .optional(),
  txnDate: z.string().optional(),
  totalAmt: z.number().optional(),
  docNumber: z.string().optional(),
  privateNote: z.string().optional(),
  createTime: z.string().optional(),
  lastUpdatedTime: z.string().optional(),
  domain: z.string().optional(),
  sparse: z.boolean().optional(),
  syncToken: z.string().optional(),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getStringValue(obj: unknown, keys: string[]): string | undefined {
  if (!isRecord(obj)) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string') return val;
  }
  return undefined;
}

function getNumberValue(obj: unknown, keys: string[]): number | undefined {
  if (!isRecord(obj)) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number') return val;
  }
  return undefined;
}

function getBooleanValue(obj: unknown, keys: string[]): boolean | undefined {
  if (!isRecord(obj)) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'boolean') return val;
  }
  return undefined;
}

function getArrayValue(obj: unknown, keys: string[]): unknown[] | undefined {
  if (!isRecord(obj)) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (Array.isArray(val)) return val;
  }
  return undefined;
}

function getObjectValue(obj: unknown, keys: string[]): Record<string, unknown> | undefined {
  if (!isRecord(obj)) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (isRecord(val)) {
      return val;
    }
  }
  return undefined;
}

export function getJournalEntryTool(proxy: PlatformProxy) {
  return createTool({
    id: 'quickbooks_get_journal_entry',
    description: 'Retrieve a QuickBooks journal entry by ID.',
    inputSchema: getJournalEntryInputSchema,
    outputSchema: getJournalEntryOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getJournalEntryOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const connection = await platformProxy.getConnection();

      if (!isRecord(connection.connection_config)) {
        throw new platformProxy.ActionError({
          type: 'missing_realm_id',
          message: 'realmId not found in the connection configuration. Please reauthenticate to set the realmId',
        });
      }

      const realmId = connection.connection_config['realmId'];

      if (!realmId || typeof realmId !== 'string') {
        throw new platformProxy.ActionError({
          type: 'missing_realm_id',
          message: 'realmId not found in the connection configuration. Please reauthenticate to set the realmId',
        });
      }

      // https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/journalentry
      const response = await platformProxy.get({
        endpoint: `/v3/company/${encodeURIComponent(realmId)}/journalentry/${encodeURIComponent(input.id)}`,
        retries: 3,
      });

      if (!response.data) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: `Journal entry with ID ${input.id} not found`,
        });
      }

      // QuickBooks may wrap the response in a JournalEntry key
      const rawData = isRecord(response.data) ? response.data['JournalEntry'] || response.data : response.data;

      // Extract ID
      const id = getStringValue(rawData, ['Id', 'id']);
      if (!id) {
        throw new platformProxy.ActionError({
          type: 'parse_error',
          message: 'Journal entry ID not found in response',
        });
      }

      // Extract line items
      const rawLines = getArrayValue(rawData, ['Line', 'line']) || [];
      type LineType = {
        id?: string;
        description?: string;
        amount: number;
        detailType: string;
        postingType: 'Debit' | 'Credit';
        accountRefValue: string;
        accountRefName?: string;
      };
      const lines = rawLines
        .map((line: unknown): LineType | null => {
          const lineId = getStringValue(line, ['Id', 'id']);
          const description = getStringValue(line, ['Description', 'description']);
          const amount = getNumberValue(line, ['Amount', 'amount']);
          const detailType = getStringValue(line, ['DetailType', 'detailType']);

          // Handle nested JournalEntryLineDetail (could be PascalCase or camelCase)
          const jeDetail = getObjectValue(line, ['JournalEntryLineDetail', 'journalEntryLineDetail']) || {};
          const postingTypeStr = getStringValue(jeDetail, ['PostingType', 'postingType']);

          // Handle nested AccountRef
          const accountRef = getObjectValue(jeDetail, ['AccountRef', 'accountRef']) || {};
          const accountRefValue = getStringValue(accountRef, ['value', 'Value']);
          const accountRefName = getStringValue(accountRef, ['name', 'Name']);

          if (amount === undefined || detailType === undefined || !postingTypeStr || !accountRefValue) {
            return null;
          }

          if (postingTypeStr !== 'Debit' && postingTypeStr !== 'Credit') {
            return null;
          }

          const result: LineType = {
            amount: amount,
            detailType: detailType,
            postingType: postingTypeStr,
            accountRefValue: accountRefValue,
          };

          if (lineId !== undefined) {
            result.id = lineId;
          }
          if (description !== undefined) {
            result.description = description;
          }
          if (accountRefName !== undefined) {
            result.accountRefName = accountRefName;
          }

          return result;
        })
        .filter((line): line is NonNullable<typeof line> => line !== null);

      // Extract other fields
      const txnDate = getStringValue(rawData, ['TxnDate', 'txnDate']);
      const totalAmt = getNumberValue(rawData, ['TotalAmt', 'totalAmt']);
      const docNumber = getStringValue(rawData, ['DocNumber', 'docNumber']);
      const privateNote = getStringValue(rawData, ['PrivateNote', 'privateNote']);
      const domain = getStringValue(rawData, ['domain', 'Domain']);
      const sparse = getBooleanValue(rawData, ['sparse', 'Sparse']);
      const syncToken = getStringValue(rawData, ['SyncToken', 'syncToken']);

      // Handle metadata
      const metadata = getObjectValue(rawData, ['MetaData', 'metadata']);
      const createTime = metadata ? getStringValue(metadata, ['CreateTime', 'createTime']) : undefined;
      const lastUpdatedTime = metadata ? getStringValue(metadata, ['LastUpdatedTime', 'lastUpdatedTime']) : undefined;

      const result: z.infer<typeof getJournalEntryOutputSchema> = {
        id: id,
      };

      if (lines.length > 0) {
        result.line = lines;
      }
      if (txnDate !== undefined) {
        result.txnDate = txnDate;
      }
      if (totalAmt !== undefined) {
        result.totalAmt = totalAmt;
      }
      if (docNumber !== undefined) {
        result.docNumber = docNumber;
      }
      if (privateNote !== undefined) {
        result.privateNote = privateNote;
      }
      if (createTime !== undefined) {
        result.createTime = createTime;
      }
      if (lastUpdatedTime !== undefined) {
        result.lastUpdatedTime = lastUpdatedTime;
      }
      if (domain !== undefined) {
        result.domain = domain;
      }
      if (sparse !== undefined) {
        result.sparse = sparse;
      }
      if (syncToken !== undefined) {
        result.syncToken = syncToken;
      }

      return result;
    },
  });
}
