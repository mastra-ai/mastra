// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy, PlatformProxyRequest } from '../../../runtime/platform-proxy.js';

export const updateAutomaticDiscountInputSchema = z.object({
  id: z
    .string()
    .describe(
      'The ID of the automatic amount off discount to update. Example: "gid://shopify/DiscountAutomaticNode/123"',
    ),
  automaticBasicDiscount: z.object({
    title: z.string().optional(),
    startsAt: z.string().optional(),
    endsAt: z.string().nullable().optional(),
    customerGets: z.record(z.string(), z.unknown()).optional(),
    minimumRequirement: z.record(z.string(), z.unknown()).optional(),
    combinesWith: z.record(z.string(), z.unknown()).optional(),
    recurringCycleLimit: z.number().optional(),
    tags: z.array(z.string()).optional(),
    context: z.record(z.string(), z.unknown()).optional(),
  }),
});

const GraphQLResponseSchema = z.object({
  data: z.object({
    discountAutomaticBasicUpdate: z
      .object({
        automaticDiscountNode: z
          .object({
            id: z.string(),
          })
          .nullable()
          .optional(),
        userErrors: z.array(
          z.object({
            field: z.array(z.string()),
            code: z.string().nullable(),
            message: z.string(),
          }),
        ),
      })
      .nullable(),
  }),
  errors: z.array(z.unknown()).optional(),
});

export const updateAutomaticDiscountOutputSchema = z.object({
  id: z.string().describe('The ID of the updated automatic discount node.'),
  userErrors: z
    .array(
      z.object({
        field: z.array(z.string()),
        code: z.string().nullable(),
        message: z.string(),
      }),
    )
    .optional()
    .describe('List of user errors returned by Shopify.'),
});

export function updateAutomaticDiscountTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_update_automatic_discount',
    description: 'Update an automatic basic Shopify discount.',
    inputSchema: updateAutomaticDiscountInputSchema,
    outputSchema: updateAutomaticDiscountOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof updateAutomaticDiscountOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const query = `
            mutation discountAutomaticBasicUpdate($id: ID!, $automaticBasicDiscount: DiscountAutomaticBasicInput!) {
                discountAutomaticBasicUpdate(id: $id, automaticBasicDiscount: $automaticBasicDiscount) {
                    automaticDiscountNode {
                        id
                    }
                    userErrors {
                        field
                        code
                        message
                    }
                }
            }
        `;

      const config: PlatformProxyRequest = {
        // https://shopify.dev/docs/api/admin-graphql/2026-01/mutations/discountAutomaticBasicUpdate
        endpoint: '/admin/api/2026-01/graphql.json',
        method: 'POST',
        data: {
          query,
          variables: {
            id: input.id,
            automaticBasicDiscount: input.automaticBasicDiscount,
          },
        },
        retries: 1,
      };

      const response = await platformProxy.post(config);

      const responseData = GraphQLResponseSchema.parse(response.data);

      if (responseData.errors && responseData.errors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'graphql_error',
          message: 'GraphQL execution error',
          errors: responseData.errors,
        });
      }

      const result = responseData.data.discountAutomaticBasicUpdate;
      if (!result) {
        throw new platformProxy.ActionError({
          type: 'unexpected_response',
          message: 'Unexpected response from Shopify',
        });
      }

      if (result.userErrors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'user_error',
          message: result.userErrors.map(e => e.message).join(', '),
          userErrors: result.userErrors,
        });
      }

      if (!result.automaticDiscountNode) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: 'Discount not found',
        });
      }

      return {
        id: result.automaticDiscountNode.id,
        userErrors: result.userErrors,
      };
    },
  });
}
