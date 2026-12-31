// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const listStatusPagesInputSchema = z.object({
  page_size: z.number().int().min(1).max(250).optional(),
  after: z.string().optional(),
});

const ProviderResponseSchema = z
  .object({
    status_pages: z.array(
      z
        .object({
          id: z.string(),
          name: z.string(),
          description: z.string().nullish(),
          public_url: z.string().nullish(),
        })
        .passthrough(),
    ),
    pagination_meta: z.object({ after: z.string().nullish() }).passthrough().optional(),
  })
  .passthrough();

export const listStatusPagesOutputSchema = ProviderResponseSchema.extend({ next_cursor: z.string().optional() });

export function listStatusPagesTool(proxy: PlatformProxy) {
  return createTool({
    id: 'incident_io_list_status_pages',
    description:
      "List the organization's status pages in incident.io, with their public URLs. Returns one page; pass next_cursor as after to continue.",
    inputSchema: listStatusPagesInputSchema,
    outputSchema: listStatusPagesOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listStatusPagesOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const params: Record<string, string> = {};
      if (input.page_size !== undefined) params['page_size'] = String(input.page_size);
      if (input.after !== undefined) params['after'] = input.after;
      const response = await platformProxy.get({ endpoint: '/v2/status_pages', params, retries: 3 });
      const data = ProviderResponseSchema.parse(response.data);
      return { ...data, next_cursor: data.pagination_meta?.after || undefined };
    },
  });
}
