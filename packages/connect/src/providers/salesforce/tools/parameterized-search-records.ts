// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const parameterizedSearchRecordsInputSchema = z.object({
  query: z.string().describe('Search string (q parameter). Example: "Acme"'),
  sobjects: z.array(z.string()).describe('Array of sObject types to search across. Example: ["Account", "Contact"]'),
  fields: z
    .array(z.string())
    .optional()
    .describe('Fields to return for each sObject. Example: ["Id", "Name", "Email"]'),
  limit: z.number().int().min(1).max(2000).optional().describe('Maximum number of results to return (1-2000).'),
  offset: z.number().int().min(0).optional().describe('Number of records to skip for pagination.'),
  orderBy: z.string().optional().describe('Field to order results by.'),
  where: z.string().optional().describe('Additional WHERE clause to filter results.'),
});

const SearchResultSchema = z
  .object({
    attributes: z.object({
      type: z.string(),
      url: z.string(),
    }),
    Id: z.string(),
  })
  .passthrough();

const ProviderResponseSchema = z.object({
  searchRecords: z.array(z.unknown()).optional(),
});

const SearchItemSchema = z.object({
  sobjectType: z.string(),
  id: z.string(),
  fields: z.record(z.string(), z.unknown()).optional(),
});

export const parameterizedSearchRecordsOutputSchema = z.object({
  results: z.array(SearchItemSchema),
});

type ParamsType = {
  q: string;
  sObject?: string | string[];
  fields?: string | string[];
  limit?: number;
  offset?: number;
  orderBy?: string;
  where?: string;
};

export function parameterizedSearchRecordsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'salesforce_parameterized_search_records',
    description: 'Run a parameterized search request across Salesforce objects.',
    inputSchema: parameterizedSearchRecordsInputSchema,
    outputSchema: parameterizedSearchRecordsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof parameterizedSearchRecordsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // Build params with arrays for repeated query parameters
      const params: ParamsType = {
        q: input.query,
      };

      // Salesforce expects repeated sObject params like: sObject=Account&sObject=Contact
      if (input.sobjects.length === 1) {
        const firstSobject = input.sobjects[0];
        if (firstSobject) {
          params.sObject = firstSobject;
        }
      } else if (input.sobjects.length > 1) {
        params.sObject = input.sobjects;
      }

      // Salesforce expects repeated fields params like: fields=Id&fields=Name
      if (input.fields && input.fields.length > 0) {
        if (input.fields.length === 1) {
          const firstField = input.fields[0];
          if (firstField) {
            params.fields = firstField;
          }
        } else {
          params.fields = input.fields;
        }
      }

      if (input.limit !== undefined) {
        params.limit = input.limit;
      }
      if (input.offset !== undefined) {
        params.offset = input.offset;
      }
      if (input.orderBy) {
        params.orderBy = input.orderBy;
      }
      if (input.where) {
        params.where = input.where;
      }

      // https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_parameterized_search.htm
      const response = await platformProxy.get({
        endpoint: '/services/data/v59.0/parameterizedSearch',
        params,
        retries: 3,
      });

      const providerData = ProviderResponseSchema.parse(response.data);

      const results: z.infer<typeof SearchItemSchema>[] = [];
      const searchRecords = providerData.searchRecords || [];

      for (const record of searchRecords) {
        const parsedRecord = SearchResultSchema.safeParse(record);
        if (parsedRecord.success) {
          const { attributes, Id, ...fields } = parsedRecord.data;
          results.push({
            sobjectType: attributes.type,
            id: Id,
            fields: Object.keys(fields).length > 0 ? fields : undefined,
          });
        }
      }

      return {
        results,
      };
    },
  });
}
