// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const executeWqlQueryInputSchema = z
  .object({
    query: z
      .string()
      .describe('The WQL query string. Example: SELECT workdayID, fullName FROM allWorkers WHERE isActive = true'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(10000)
      .optional()
      .describe('Maximum number of rows to return per page. Defaults vary by tenant; maximum is 10,000.'),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Zero-based index of the first row to return. Use with limit for pagination.'),
  })
  .describe('Input for executing a Workday Query Language (WQL) query');

const ProviderResponseSchema = z.object({
  total: z.number(),
  data: z.array(z.record(z.string(), z.unknown())),
});

export const executeWqlQueryOutputSchema = z
  .object({
    total: z.number().describe('Total number of rows matching the query across all pages.'),
    rows: z
      .array(z.record(z.string(), z.unknown()))
      .describe(
        'Result rows from the WQL query. Each object contains key-value pairs corresponding to the selected fields.',
      ),
  })
  .describe('Output of a Workday Query Language (WQL) query execution');

export function executeWqlQueryTool(proxy: PlatformProxy) {
  return createTool({
    id: 'workday_oauth_execute_wql_query',
    description: 'Execute a Workday Query Language (WQL) query and return structured tabular results',
    inputSchema: executeWqlQueryInputSchema,
    outputSchema: executeWqlQueryOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof executeWqlQueryOutputSchema>> => {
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

      const endpoint = `/wql/v1/${encodeURIComponent(tenant)}/data`;

      let response;
      if (input.query.length > 2048) {
        // https://developer.workday.com/documentation/GUID-5c940864-7651-4e28-a9d2-79b45292e66a-enHYPHENus
        response = await platformProxy.post({
          endpoint,
          data: {
            query: input.query,
            ...(input.limit !== undefined && { limit: input.limit }),
            ...(input.offset !== undefined && { offset: input.offset }),
          },
          retries: 3,
        });
      } else {
        // https://developer.workday.com/documentation/GUID-5c940864-7651-4e28-a9d2-79b45292e66a-enHYPHENus
        response = await platformProxy.get({
          endpoint,
          params: {
            query: input.query,
            ...(input.limit !== undefined && { limit: String(input.limit) }),
            ...(input.offset !== undefined && { offset: String(input.offset) }),
          },
          retries: 3,
        });
      }

      const parsed = ProviderResponseSchema.safeParse(response.data);
      if (!parsed.success) {
        throw new platformProxy.ActionError({
          type: 'invalid_response',
          message: 'The WQL response did not match the expected shape.',
          details: parsed.error.message,
        });
      }

      const output = {
        total: parsed.data.total,
        rows: parsed.data.data,
      };

      // Nango caps action output at 2 MB; leave headroom for serialization overhead.
      const MAX_OUTPUT_BYTES = 1_900_000;
      const outputSize = Buffer.byteLength(JSON.stringify(output), 'utf8');
      if (outputSize > MAX_OUTPUT_BYTES) {
        throw new platformProxy.ActionError({
          type: 'response_too_large',
          message:
            'The WQL result exceeds the maximum action output size. Reduce the limit or select fewer fields and retry.',
          sizeBytes: outputSize,
        });
      }

      return output;
    },
  });
}
