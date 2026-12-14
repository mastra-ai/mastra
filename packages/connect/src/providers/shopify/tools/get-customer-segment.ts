// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getCustomerSegmentInputSchema = z.object({
  id: z.string().describe('GraphQL ID of the segment. Example: "gid://shopify/Segment/1234567890"'),
});

const ProviderCustomerSegmentSchema = z.object({
  name: z.string().nullable(),
  query: z.string().nullable(),
  creationDate: z.string().nullable(),
  lastEditDate: z.string().nullable(),
});

const GraphQLResponseSchema = z.object({
  data: z
    .object({
      segment: ProviderCustomerSegmentSchema.nullable(),
    })
    .optional(),
  errors: z
    .array(
      z.object({
        message: z.string(),
        extensions: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .optional(),
});

export const getCustomerSegmentOutputSchema = z.object({
  name: z.string(),
  query: z.string(),
  creationDate: z.string(),
  lastEditDate: z.string(),
});

export function getCustomerSegmentTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_get_customer_segment',
    description: 'Retrieve a Shopify customer segment by GraphQL ID.',
    inputSchema: getCustomerSegmentInputSchema,
    outputSchema: getCustomerSegmentOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getCustomerSegmentOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql/2024-10/queries/segment
        endpoint: '/admin/api/2024-10/graphql.json',
        data: {
          query: `
                    query GetSegment($id: ID!) {
                        segment(id: $id) {
                            name
                            query
                            creationDate
                            lastEditDate
                        }
                    }
                `,
          variables: {
            id: input.id,
          },
        },
        retries: 3,
      });

      const parsed = z.record(z.string(), z.unknown()).parse(response.data);

      const graphQLResponse = GraphQLResponseSchema.parse(parsed);

      if (graphQLResponse.errors && graphQLResponse.errors.length > 0) {
        const firstError = graphQLResponse.errors[0];
        if (firstError) {
          throw new platformProxy.ActionError({
            type: 'provider_error',
            message: firstError.message,
            errors: graphQLResponse.errors,
          });
        }
      }

      const segment = graphQLResponse.data && graphQLResponse.data.segment;

      if (!segment) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: `Customer segment not found for ID: ${input.id}`,
        });
      }

      if (
        segment.name == null ||
        segment.query == null ||
        segment.creationDate == null ||
        segment.lastEditDate == null
      ) {
        throw new platformProxy.ActionError({
          type: 'incomplete_data',
          message: 'Customer segment data is incomplete.',
        });
      }

      return {
        name: segment.name,
        query: segment.query,
        creationDate: segment.creationDate,
        lastEditDate: segment.lastEditDate,
      };
    },
  });
}
