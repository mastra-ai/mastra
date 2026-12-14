// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const deleteWebhookSubscriptionInputSchema = z.object({
  id: z
    .string()
    .describe('The ID of the webhook subscription to delete. Example: "gid://shopify/WebhookSubscription/1234567890"'),
});

const UserErrorSchema = z.object({
  field: z.array(z.string()).optional(),
  message: z.string(),
});

const ProviderResponseSchema = z.object({
  data: z.object({
    webhookSubscriptionDelete: z.object({
      deletedWebhookSubscriptionId: z.string().nullable().optional(),
      userErrors: z.array(UserErrorSchema),
    }),
  }),
  errors: z.array(z.unknown()).optional(),
});

export const deleteWebhookSubscriptionOutputSchema = z.object({
  id: z.string().optional(),
  userErrors: z.array(
    z.object({
      field: z.array(z.string()).optional(),
      message: z.string(),
    }),
  ),
});

export function deleteWebhookSubscriptionTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_delete_webhook_subscription',
    description: 'Delete a Shopify webhook subscription.',
    inputSchema: deleteWebhookSubscriptionInputSchema,
    outputSchema: deleteWebhookSubscriptionOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof deleteWebhookSubscriptionOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const query = `
            mutation webhookSubscriptionDelete($id: ID!) {
                webhookSubscriptionDelete(id: $id) {
                    deletedWebhookSubscriptionId
                    userErrors {
                        field
                        message
                    }
                }
            }
        `;

      // https://shopify.dev/docs/api/admin-graphql/2025-01/mutations/webhookSubscriptionDelete
      const response = await platformProxy.post({
        endpoint: '/admin/api/2025-01/graphql.json',
        data: {
          query,
          variables: {
            id: input.id,
          },
        },
        retries: 10,
      });

      const parsed = ProviderResponseSchema.parse(response.data);

      if (parsed.errors && parsed.errors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'graphql_error',
          message: 'GraphQL request returned errors',
          errors: parsed.errors,
        });
      }

      const result = parsed.data.webhookSubscriptionDelete;

      return {
        ...(result.deletedWebhookSubscriptionId != null && { id: result.deletedWebhookSubscriptionId }),
        userErrors: result.userErrors.map(error => ({
          ...(error.field !== undefined && { field: error.field }),
          message: error.message,
        })),
      };
    },
  });
}
