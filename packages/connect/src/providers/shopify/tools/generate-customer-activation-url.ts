// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const generateCustomerActivationUrlInputSchema = z.object({
  customerId: z
    .string()
    .describe('The ID of the customer that the URL is generated for. Example: "gid://shopify/Customer/105906728"'),
});

const UserErrorSchema = z.object({
  field: z.array(z.string()).optional(),
  message: z.string(),
});

const ProviderPayloadSchema = z.object({
  data: z
    .object({
      customerGenerateAccountActivationUrl: z
        .object({
          accountActivationUrl: z.string().nullable().optional(),
          userErrors: z.array(UserErrorSchema),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
  errors: z.array(z.unknown()).optional(),
});

export const generateCustomerActivationUrlOutputSchema = z.object({
  accountActivationUrl: z.string().optional(),
  userErrors: z.array(UserErrorSchema),
});

export function generateCustomerActivationUrlTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_generate_customer_activation_url',
    description: 'Generate an account activation URL for a Shopify customer.',
    inputSchema: generateCustomerActivationUrlInputSchema,
    outputSchema: generateCustomerActivationUrlOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof generateCustomerActivationUrlOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql/2026-01/mutations/customerGenerateAccountActivationUrl
        endpoint: '/admin/api/2026-01/graphql.json',
        data: {
          query: `mutation customerGenerateAccountActivationUrl($customerId: ID!) {
  customerGenerateAccountActivationUrl(customerId: $customerId) {
    accountActivationUrl
    userErrors {
      field
      message
    }
  }
}`,
          variables: {
            customerId: input.customerId,
          },
        },
        retries: 3,
      });

      const providerPayload = ProviderPayloadSchema.parse(response.data);

      if (providerPayload.errors && providerPayload.errors.length > 0) {
        const firstError = z.object({ message: z.string() }).parse(providerPayload.errors[0]);
        throw new platformProxy.ActionError({
          type: 'provider_error',
          message: firstError.message,
        });
      }

      const result = providerPayload.data?.customerGenerateAccountActivationUrl;
      if (!result) {
        throw new platformProxy.ActionError({
          type: 'provider_error',
          message: 'Unexpected null response from Shopify',
        });
      }

      return {
        ...(result.accountActivationUrl != null && { accountActivationUrl: result.accountActivationUrl }),
        userErrors: result.userErrors,
      };
    },
  });
}
