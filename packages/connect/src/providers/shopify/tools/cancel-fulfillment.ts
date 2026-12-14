// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy, PlatformProxyRequest } from '../../../runtime/platform-proxy.js';

export const cancelFulfillmentInputSchema = z.object({
  fulfillmentId: z
    .string()
    .describe('The ID of the fulfillment to cancel. Example: "gid://shopify/Fulfillment/1234567890"'),
});

const UserErrorSchema = z.object({
  field: z.array(z.string()).optional(),
  message: z.string(),
});

export const cancelFulfillmentOutputSchema = z.object({
  status: z.string().optional(),
  userErrors: z.array(UserErrorSchema),
});

const GraphQlResponseSchema = z.object({
  data: z
    .object({
      fulfillmentCancel: z
        .object({
          fulfillment: z
            .object({
              id: z.string().optional(),
              status: z.string().optional(),
            })
            .optional()
            .nullable(),
          userErrors: z.array(UserErrorSchema).optional(),
        })
        .optional(),
    })
    .optional(),
  errors: z.array(z.unknown()).optional(),
});

export function cancelFulfillmentTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_cancel_fulfillment',
    description: 'Cancel a Shopify fulfillment',
    inputSchema: cancelFulfillmentInputSchema,
    outputSchema: cancelFulfillmentOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof cancelFulfillmentOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const config: PlatformProxyRequest = {
        // https://shopify.dev/docs/api/admin-graphql/latest/mutations/fulfillmentCancel
        endpoint: '/admin/api/2026-04/graphql.json',
        data: {
          query: `
                    mutation fulfillmentCancel($id: ID!) {
                        fulfillmentCancel(id: $id) {
                            fulfillment {
                                id
                                status
                            }
                            userErrors {
                                field
                                message
                            }
                        }
                    }
                `,
          variables: {
            id: input.fulfillmentId,
          },
        },
        retries: 3,
      };

      const response = await platformProxy.post(config);

      const payload = GraphQlResponseSchema.parse(response.data);

      if (payload.errors && payload.errors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'graphql_error',
          message: 'GraphQL errors occurred',
          errors: payload.errors,
        });
      }

      const fulfillmentCancel = payload.data?.fulfillmentCancel;

      if (!fulfillmentCancel) {
        throw new platformProxy.ActionError({
          type: 'provider_error',
          message: 'Unexpected response from Shopify: fulfillmentCancel is missing',
        });
      }

      const userErrors = fulfillmentCancel.userErrors || [];
      const status = fulfillmentCancel.fulfillment?.status;

      return {
        status: status,
        userErrors: userErrors,
      };
    },
  });
}
