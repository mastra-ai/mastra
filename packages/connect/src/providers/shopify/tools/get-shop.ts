// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getShopInputSchema = z.object({});

const ProviderShopSchema = z.object({
  name: z.string(),
  email: z.string().optional(),
  myshopifyDomain: z.string().optional(),
  currencyCode: z.string().optional(),
  plan: z
    .object({
      displayName: z.string().optional(),
      partnerDevelopment: z.boolean().optional(),
      shopifyPlus: z.boolean().optional(),
    })
    .optional(),
});

export const getShopOutputSchema = z.object({
  name: z.string(),
  email: z.string().optional(),
  myshopifyDomain: z.string().optional(),
  currencyCode: z.string().optional(),
  plan: z
    .object({
      displayName: z.string().optional(),
      partnerDevelopment: z.boolean().optional(),
      shopifyPlus: z.boolean().optional(),
    })
    .optional(),
});

export function getShopTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_get_shop',
    description: 'Retrieve Shopify shop metadata for the connected store.',
    inputSchema: getShopInputSchema,
    outputSchema: getShopOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getShopOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql/2025-01/queries/shop
        endpoint: '/admin/api/2025-01/graphql.json',
        data: {
          query: `
                    query {
                        shop {
                            name
                            email
                            myshopifyDomain
                            currencyCode
                            plan {
                                displayName
                                partnerDevelopment
                                shopifyPlus
                            }
                        }
                    }
                `,
        },
        retries: 3,
      });

      const graphQLResponse = z
        .object({
          data: z
            .object({
              shop: z.unknown(),
            })
            .optional(),
          errors: z.array(z.unknown()).optional(),
        })
        .parse(response.data);

      if (graphQLResponse.errors && graphQLResponse.errors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'graphql_error',
          message: 'Shopify GraphQL query returned errors',
          errors: graphQLResponse.errors,
        });
      }

      if (!graphQLResponse.data || !graphQLResponse.data.shop) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: 'Shop data not found in response',
        });
      }

      const shop = ProviderShopSchema.parse(graphQLResponse.data.shop);

      return {
        name: shop.name,
        ...(shop.email !== undefined && { email: shop.email }),
        ...(shop.myshopifyDomain !== undefined && { myshopifyDomain: shop.myshopifyDomain }),
        ...(shop.currencyCode !== undefined && { currencyCode: shop.currencyCode }),
        ...(shop.plan !== undefined && {
          plan: {
            ...(shop.plan.displayName !== undefined && { displayName: shop.plan.displayName }),
            ...(shop.plan.partnerDevelopment !== undefined && { partnerDevelopment: shop.plan.partnerDevelopment }),
            ...(shop.plan.shopifyPlus !== undefined && { shopifyPlus: shop.plan.shopifyPlus }),
          },
        }),
      };
    },
  });
}
