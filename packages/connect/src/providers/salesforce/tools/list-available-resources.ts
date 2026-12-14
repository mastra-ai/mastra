// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const listAvailableResourcesInputSchema = z.object({});

const ProviderVersionSchema = z.object({
  version: z.string(),
  label: z.string(),
  url: z.string(),
});

const ProviderResponseSchema = z.array(ProviderVersionSchema);

const VersionSchema = z.object({
  version: z.string(),
  label: z.string(),
  url: z.string(),
});

export const listAvailableResourcesOutputSchema = z.object({
  versions: z.array(VersionSchema),
});

export function listAvailableResourcesTool(proxy: PlatformProxy) {
  return createTool({
    id: 'salesforce_list_available_resources',
    description: 'Discover supported Salesforce REST resource versions and root URLs.',
    inputSchema: listAvailableResourcesInputSchema,
    outputSchema: listAvailableResourcesOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listAvailableResourcesOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_list.htm
      const response = await platformProxy.get({
        endpoint: '/services/data',
        retries: 3,
      });

      const versions = ProviderResponseSchema.parse(response.data);

      return {
        versions: versions.map(v => ({
          version: v.version,
          label: v.label,
          url: v.url,
        })),
      };
    },
  });
}
