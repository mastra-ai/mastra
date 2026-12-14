// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy, PlatformProxyRequest } from '../../../runtime/platform-proxy.js';

export const listCollectionsInputSchema = z.object({
  first: z.number().int().min(1).max(250).optional().describe('Number of collections to return. Max 250. Example: 10'),
  after: z.string().optional().describe('Pagination cursor from the previous response. Omit for the first page.'),
  sortKey: z
    .enum(['ID', 'RELEVANCE', 'SORT_ORDER', 'TITLE', 'UPDATED_AT'])
    .optional()
    .describe('Sort key. Valid values: ID, RELEVANCE, SORT_ORDER, TITLE, UPDATED_AT.'),
  reverse: z.boolean().optional().describe('Reverse the order of the underlying list. Default: false'),
  query: z
    .string()
    .optional()
    .describe('Filter query using Shopify API search syntax. Example: "collection_type:smart"'),
});

const CollectionSchema = z.object({
  id: z.string(),
  title: z.string().optional(),
  handle: z.string().optional(),
  updatedAt: z.string().optional(),
  descriptionHtml: z.string().nullable().optional(),
  sortOrder: z.string().optional(),
  templateSuffix: z.string().nullable().optional(),
});

export const listCollectionsOutputSchema = z.object({
  items: z.array(CollectionSchema),
  nextCursor: z.string().optional(),
});

const GraphQLResponseSchema = z.object({
  data: z
    .object({
      collections: z.object({
        edges: z.array(
          z.object({
            node: z.object({
              id: z.string(),
              title: z.string().optional(),
              handle: z.string().optional(),
              updatedAt: z.string().optional(),
              descriptionHtml: z.string().nullable().optional(),
              sortOrder: z.string().optional(),
              templateSuffix: z.string().nullable().optional(),
            }),
            cursor: z.string(),
          }),
        ),
        pageInfo: z.object({
          hasNextPage: z.boolean(),
          endCursor: z.string().nullable().optional(),
        }),
      }),
    })
    .optional(),
  errors: z.array(z.unknown()).optional(),
});

export function listCollectionsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_list_collections',
    description: 'List Shopify collections with cursor pagination.',
    inputSchema: listCollectionsInputSchema,
    outputSchema: listCollectionsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listCollectionsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const config: PlatformProxyRequest = {
        // https://shopify.dev/docs/api/admin-graphql/2025-04/queries/collections
        endpoint: '/admin/api/2025-04/graphql.json',
        data: {
          query: `
                    query collections($first: Int!, $after: String, $sortKey: CollectionSortKeys, $reverse: Boolean, $query: String) {
                        collections(first: $first, after: $after, sortKey: $sortKey, reverse: $reverse, query: $query) {
                            edges {
                                node {
                                    id
                                    title
                                    handle
                                    updatedAt
                                    descriptionHtml
                                    sortOrder
                                    templateSuffix
                                }
                                cursor
                            }
                            pageInfo {
                                hasNextPage
                                endCursor
                            }
                        }
                    }
                `,
          variables: {
            first: input.first ?? 10,
            after: input.after,
            sortKey: input.sortKey,
            reverse: input.reverse,
            query: input.query,
          },
        },
        retries: 3,
      };

      const response = await platformProxy.post(config);

      const validated = GraphQLResponseSchema.parse(response.data);

      if (validated.errors && validated.errors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'graphql_error',
          message: 'Shopify GraphQL returned errors',
          errors: validated.errors,
        });
      }

      if (!validated.data) {
        throw new platformProxy.ActionError({
          type: 'no_data',
          message: 'Shopify GraphQL returned no data',
        });
      }

      const items = validated.data.collections.edges.map(edge => {
        const node = edge.node;
        return {
          id: node.id,
          ...(node.title !== undefined && { title: node.title }),
          ...(node.handle !== undefined && { handle: node.handle }),
          ...(node.updatedAt !== undefined && { updatedAt: node.updatedAt }),
          ...(node.descriptionHtml != null && { descriptionHtml: node.descriptionHtml }),
          ...(node.sortOrder !== undefined && { sortOrder: node.sortOrder }),
          ...(node.templateSuffix != null && { templateSuffix: node.templateSuffix }),
        };
      });

      return {
        items,
        ...(validated.data.collections.pageInfo.hasNextPage && validated.data.collections.pageInfo.endCursor != null
          ? { nextCursor: validated.data.collections.pageInfo.endCursor }
          : {}),
      };
    },
  });
}
