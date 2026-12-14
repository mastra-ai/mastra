// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const completeDraftOrderInputSchema = z.object({
  draftOrderId: z
    .string()
    .describe('The ID of the draft order to complete. Example: "gid://shopify/DraftOrder/1234567890"'),
  paymentPending: z.boolean().optional().describe('Whether the order should be created with payment pending.'),
});

const ProviderDraftOrderSchema = z.object({
  id: z.string().optional(),
  order: z
    .object({
      id: z.string().optional(),
    })
    .optional(),
});

const ProviderErrorSchema = z.object({
  message: z.string(),
  field: z.string().nullable().optional(),
});

const ProviderResponseSchema = z.object({
  data: z
    .object({
      draftOrderComplete: z
        .object({
          draftOrder: ProviderDraftOrderSchema.nullable().optional(),
          userErrors: z.array(ProviderErrorSchema).optional(),
        })
        .optional(),
    })
    .optional(),
  errors: z
    .array(
      z.object({
        message: z.string(),
        path: z.array(z.string().or(z.number())).optional(),
        extensions: z
          .object({
            code: z.string().optional(),
          })
          .optional(),
      }),
    )
    .optional(),
});

export const completeDraftOrderOutputSchema = z.object({
  draftOrderId: z.string().optional(),
  orderId: z.string().optional(),
});

export function completeDraftOrderTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_complete_draft_order',
    description: 'Complete a Shopify draft order and convert it into an order.',
    inputSchema: completeDraftOrderInputSchema,
    outputSchema: completeDraftOrderOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof completeDraftOrderOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql/2026-01/mutations/draftOrderComplete
        endpoint: '/admin/api/2026-01/graphql.json',
        data: {
          query: `
                    mutation draftOrderComplete($id: ID!, $paymentPending: Boolean) {
                        draftOrderComplete(id: $id, paymentPending: $paymentPending) {
                            draftOrder {
                                id
                                order {
                                    id
                                }
                            }
                            userErrors {
                                message
                                field
                            }
                        }
                    }
                `,
          variables: {
            id: input.draftOrderId,
            paymentPending: input.paymentPending ?? false,
          },
        },
        retries: 1,
      });

      const payload = ProviderResponseSchema.parse(response.data);

      if (payload.errors && payload.errors.length > 0) {
        const error = payload.errors[0];
        if (error) {
          const isAccessDeniedOnDraftOrder =
            error.extensions?.code === 'ACCESS_DENIED' &&
            error.path &&
            error.path.length >= 2 &&
            error.path[error.path.length - 1] === 'draftOrder';

          if (!isAccessDeniedOnDraftOrder) {
            throw new platformProxy.ActionError({
              type: 'provider_error',
              message: error.message,
            });
          }
        }
      }

      const result = payload.data?.draftOrderComplete;
      if (!result) {
        throw new platformProxy.ActionError({
          type: 'unexpected_response',
          message: 'Unexpected response from Shopify.',
        });
      }

      if (result.userErrors && result.userErrors.length > 0) {
        const error = result.userErrors[0];
        if (error) {
          throw new platformProxy.ActionError({
            type: 'completion_failed',
            message: error.message,
            field: error.field,
          });
        }
      }

      const draftOrder = result.draftOrder;
      if (draftOrder && draftOrder.id) {
        return {
          draftOrderId: draftOrder.id,
          ...(draftOrder.order?.id && { orderId: draftOrder.order.id }),
        };
      }

      return {
        draftOrderId: input.draftOrderId,
      };
    },
  });
}
