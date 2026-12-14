// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getLimitsInputSchema = z.object({});

const LimitValueSchema = z.object({
  Max: z.number(),
  Remaining: z.number(),
});

const ProviderResponseSchema = z.record(z.string(), LimitValueSchema);

export const getLimitsOutputSchema = z.record(
  z.string(),
  z.object({
    max: z.number(),
    remaining: z.number(),
  }),
);

export function getLimitsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'salesforce_get_limits',
    description: 'Retrieve current org API usage and platform limits',
    inputSchema: getLimitsInputSchema,
    outputSchema: getLimitsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getLimitsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_limits.htm
      const response = await platformProxy.get({
        endpoint: '/services/data/v60.0/limits',
        retries: 3,
      });

      const providerResponse = ProviderResponseSchema.parse(response.data);

      const result: Record<string, { max: number; remaining: number }> = {};

      for (const limitName of Object.keys(providerResponse)) {
        const limitData = providerResponse[limitName];
        if (limitData) {
          result[limitName] = {
            max: limitData.Max,
            remaining: limitData.Remaining,
          };
        }
      }

      return result;
    },
  });
}
