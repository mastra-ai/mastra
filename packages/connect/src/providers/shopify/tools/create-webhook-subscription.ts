// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy, PlatformProxyRequest } from '../../../runtime/platform-proxy.js';

export const createWebhookSubscriptionInputSchema = z.object({
  topic: z.string().describe('The webhook topic enum value. Example: ORDERS_CREATE'),
  webhookSubscription: z.object({
    callbackUrl: z.string().describe('The HTTPS URL to send webhooks to'),
    format: z.string().optional().describe('Payload format (JSON or XML)'),
    includeFields: z.array(z.string()).optional().describe('Fields to include in the webhook payload'),
  }),
});

const UserErrorSchema = z.object({
  field: z.array(z.string()).optional(),
  message: z.string(),
});

const WebhookSubscriptionSchema = z.object({
  id: z.string().optional(),
  topic: z.string().optional(),
  callbackUrl: z.string().optional(),
  format: z.string().optional(),
  includeFields: z.array(z.string()).optional(),
});

export const createWebhookSubscriptionOutputSchema = z.object({
  webhookSubscription: WebhookSubscriptionSchema.optional(),
  userErrors: z.array(UserErrorSchema),
});

const GraphQLResponseSchema = z.object({
  data: z
    .object({
      webhookSubscriptionCreate: z
        .object({
          webhookSubscription: z.unknown().optional(),
          userErrors: z.unknown().optional(),
        })
        .optional(),
    })
    .optional(),
  errors: z.array(z.unknown()).optional(),
});

export function createWebhookSubscriptionTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_create_webhook_subscription',
    description: 'Create a webhook subscription in Shopify.',
    inputSchema: createWebhookSubscriptionInputSchema,
    outputSchema: createWebhookSubscriptionOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof createWebhookSubscriptionOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const query = `
            mutation webhookSubscriptionCreate($topic: WebhookSubscriptionTopic!, $webhookSubscription: WebhookSubscriptionInput!) {
                webhookSubscriptionCreate(topic: $topic, webhookSubscription: $webhookSubscription) {
                    webhookSubscription {
                        id
                        topic
                        callbackUrl
                        format
                        includeFields
                    }
                    userErrors {
                        field
                        message
                    }
                }
            }
        `;

      const variables = {
        topic: input.topic,
        webhookSubscription: {
          callbackUrl: input.webhookSubscription.callbackUrl,
          ...(input.webhookSubscription.format !== undefined && { format: input.webhookSubscription.format }),
          ...(input.webhookSubscription.includeFields !== undefined && {
            includeFields: input.webhookSubscription.includeFields,
          }),
        },
      };

      const config: PlatformProxyRequest = {
        // https://shopify.dev/docs/api/admin-graphql/latest/mutations/webhookSubscriptionCreate
        endpoint: '/admin/api/2025-10/graphql.json',
        data: {
          query,
          variables,
        },
        retries: 3,
      };

      const response = await platformProxy.post(config);

      const parsed = GraphQLResponseSchema.parse(response.data);

      if (parsed.errors && parsed.errors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'graphql_error',
          message: 'Shopify GraphQL API returned errors',
          errors: parsed.errors,
        });
      }

      const payload = parsed.data?.webhookSubscriptionCreate;

      if (!payload) {
        throw new platformProxy.ActionError({
          type: 'provider_error',
          message: 'Unexpected response from Shopify GraphQL API',
        });
      }

      const userErrors = z.array(UserErrorSchema).parse(payload.userErrors || []);

      if (userErrors.length > 0) {
        return {
          userErrors,
        };
      }

      const rawSubscription = payload.webhookSubscription;
      const subscription = rawSubscription ? WebhookSubscriptionSchema.parse(rawSubscription) : undefined;

      return {
        ...(subscription && { webhookSubscription: subscription }),
        userErrors,
      };
    },
  });
}
