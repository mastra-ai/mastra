// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getGiftCardInputSchema = z.object({
  id: z.string().describe('The GraphQL ID of the gift card. Example: "gid://shopify/GiftCard/123456789"'),
});

const MoneyV2Schema = z.object({
  amount: z.string(),
  currencyCode: z.string(),
});

const CustomerSchema = z.object({
  id: z.string(),
  firstName: z.string().optional().nullable(),
  lastName: z.string().optional().nullable(),
  email: z.string().optional().nullable(),
});

const GiftCardSchema = z.object({
  id: z.string(),
  balance: MoneyV2Schema,
  initialValue: MoneyV2Schema,
  customer: CustomerSchema.nullable().optional(),
  expiresOn: z.string().nullable().optional(),
  maskedCode: z.string(),
  createdAt: z.string(),
});

const GraphQLErrorSchema = z.object({
  message: z.string(),
  path: z.array(z.unknown()).optional(),
});

const GraphQLResponseSchema = z.object({
  data: z
    .object({
      giftCard: GiftCardSchema.nullable().optional(),
    })
    .nullable()
    .optional(),
  errors: z.array(GraphQLErrorSchema).optional(),
});

export const getGiftCardOutputSchema = z.object({
  id: z.string(),
  balance: MoneyV2Schema,
  initialValue: MoneyV2Schema,
  customer: CustomerSchema.optional(),
  expiresOn: z.string().optional(),
  maskedCode: z.string(),
  createdAt: z.string(),
});

export function getGiftCardTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_get_gift_card',
    description: 'Retrieve a Shopify gift card by GraphQL ID.',
    inputSchema: getGiftCardInputSchema,
    outputSchema: getGiftCardOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getGiftCardOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql/2025-07/queries/giftCard
        endpoint: '/admin/api/2025-07/graphql.json',
        data: {
          query: `
                    query GetGiftCard($id: ID!) {
                        giftCard(id: $id) {
                            id
                            balance {
                                amount
                                currencyCode
                            }
                            initialValue {
                                amount
                                currencyCode
                            }
                            customer {
                                id
                                firstName
                                lastName
                                email
                            }
                            expiresOn
                            maskedCode
                            createdAt
                        }
                    }
                `,
          variables: {
            id: input.id,
          },
        },
        retries: 3,
      });

      const parsed = GraphQLResponseSchema.parse(response.data);

      if (parsed.errors && parsed.errors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'provider_error',
          message: parsed.errors[0]?.message || 'Unknown Shopify GraphQL error',
          errors: parsed.errors,
        });
      }

      const giftCard = parsed.data?.giftCard;

      if (!giftCard) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: `Gift card not found for ID: ${input.id}`,
        });
      }

      return {
        id: giftCard.id,
        balance: giftCard.balance,
        initialValue: giftCard.initialValue,
        ...(giftCard.customer != null && { customer: giftCard.customer }),
        ...(giftCard.expiresOn != null && { expiresOn: giftCard.expiresOn }),
        maskedCode: giftCard.maskedCode,
        createdAt: giftCard.createdAt,
      };
    },
  });
}
