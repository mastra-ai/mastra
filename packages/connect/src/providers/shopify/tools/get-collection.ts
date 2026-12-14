// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getCollectionInputSchema = z.object({
  collectionId: z.string().describe('The GraphQL ID of the collection. Example: "gid://shopify/Collection/841564295"'),
});

const CollectionImageSchema = z.object({
  url: z.string(),
  height: z.number().optional(),
  width: z.number().optional(),
});

const CollectionRuleSchema = z.object({
  column: z.string(),
  relation: z.string(),
  condition: z.string(),
});

const CollectionRuleSetSchema = z.object({
  appliedDisjunctively: z.boolean(),
  rules: z.array(CollectionRuleSchema),
});

const CollectionSeoSchema = z.object({
  title: z.string().optional().nullable(),
  description: z.string().optional().nullable(),
});

const ProviderCollectionSchema = z.object({
  id: z.string(),
  title: z.string(),
  handle: z.string(),
  description: z.string().optional().nullable(),
  descriptionHtml: z.string().optional().nullable(),
  updatedAt: z.string(),
  sortOrder: z.string(),
  image: CollectionImageSchema.nullable().optional(),
  ruleSet: CollectionRuleSetSchema.nullable().optional(),
  seo: CollectionSeoSchema.nullable().optional(),
});

export const getCollectionOutputSchema = z.object({
  id: z.string(),
  title: z.string(),
  handle: z.string(),
  description: z.string().optional(),
  descriptionHtml: z.string().optional(),
  updatedAt: z.string(),
  sortOrder: z.string(),
  image: z
    .object({
      url: z.string(),
      height: z.number().optional(),
      width: z.number().optional(),
    })
    .optional(),
  ruleSet: z
    .object({
      appliedDisjunctively: z.boolean(),
      rules: z.array(
        z.object({
          column: z.string(),
          relation: z.string(),
          condition: z.string(),
        }),
      ),
    })
    .optional(),
  seo: z
    .object({
      title: z.string().optional(),
      description: z.string().optional(),
    })
    .optional(),
});

export function getCollectionTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_get_collection',
    description: 'Retrieve a Shopify collection by GraphQL ID.',
    inputSchema: getCollectionInputSchema,
    outputSchema: getCollectionOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getCollectionOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql
        endpoint: '/admin/api/2025-04/graphql.json',
        data: {
          query: `
                    query GetCollection($id: ID!) {
                        collection(id: $id) {
                            id
                            title
                            handle
                            description
                            descriptionHtml
                            updatedAt
                            sortOrder
                            image {
                                url
                                height
                                width
                            }
                            ruleSet {
                                appliedDisjunctively
                                rules {
                                    column
                                    relation
                                    condition
                                }
                            }
                            seo {
                                title
                                description
                            }
                        }
                    }
                `,
          variables: {
            id: input.collectionId,
          },
        },
        retries: 3,
      });

      const GraphQLResponseSchema = z.object({
        data: z
          .object({
            collection: z.unknown().optional().nullable(),
          })
          .optional()
          .nullable(),
        errors: z.array(z.unknown()).optional().nullable(),
      });

      const responseData = GraphQLResponseSchema.parse(response.data);
      if (responseData.errors && responseData.errors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'provider_error',
          message: 'Shopify GraphQL returned errors',
          errors: responseData.errors,
        });
      }

      const collection = responseData.data?.collection;
      if (!collection) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: 'Collection not found',
          collectionId: input.collectionId,
        });
      }

      const providerCollection = ProviderCollectionSchema.parse(collection);

      return {
        id: providerCollection.id,
        title: providerCollection.title,
        handle: providerCollection.handle,
        ...(providerCollection.description != null &&
          providerCollection.description !== '' && { description: providerCollection.description }),
        ...(providerCollection.descriptionHtml != null &&
          providerCollection.descriptionHtml !== '' && { descriptionHtml: providerCollection.descriptionHtml }),
        updatedAt: providerCollection.updatedAt,
        sortOrder: providerCollection.sortOrder,
        ...(providerCollection.image != null && {
          image: {
            url: providerCollection.image.url,
            ...(providerCollection.image.height !== undefined && { height: providerCollection.image.height }),
            ...(providerCollection.image.width !== undefined && { width: providerCollection.image.width }),
          },
        }),
        ...(providerCollection.ruleSet != null && {
          ruleSet: {
            appliedDisjunctively: providerCollection.ruleSet.appliedDisjunctively,
            rules: providerCollection.ruleSet.rules.map(rule => ({
              column: rule.column,
              relation: rule.relation,
              condition: rule.condition,
            })),
          },
        }),
        ...(providerCollection.seo != null && {
          seo: {
            ...(providerCollection.seo.title != null && { title: providerCollection.seo.title }),
            ...(providerCollection.seo.description != null && { description: providerCollection.seo.description }),
          },
        }),
      };
    },
  });
}
