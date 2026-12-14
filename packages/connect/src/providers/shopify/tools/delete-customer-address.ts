// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const deleteCustomerAddressInputSchema = z.object({
  customer_id: z.string().describe('The Shopify customer GID. Example: "gid://shopify/Customer/1234567890"'),
  address_id: z
    .string()
    .describe('The Shopify mailing address GID to delete. Example: "gid://shopify/MailingAddress/1234567890"'),
});

const ProviderResponseSchema = z.object({
  data: z.object({
    customerAddressDelete: z
      .object({
        deletedAddressId: z.string().nullable().optional(),
        userErrors: z.array(
          z.object({
            field: z.array(z.string()).optional(),
            message: z.string(),
          }),
        ),
      })
      .nullable()
      .optional(),
  }),
  errors: z
    .array(
      z.object({
        message: z.string(),
      }),
    )
    .optional(),
});

export const deleteCustomerAddressOutputSchema = z.object({
  deleted_address_id: z.string().optional(),
});

export function deleteCustomerAddressTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_delete_customer_address',
    description: 'Delete an address from a Shopify customer.',
    inputSchema: deleteCustomerAddressInputSchema,
    outputSchema: deleteCustomerAddressOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof deleteCustomerAddressOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql/2025-07/mutations/customerAddressDelete
        endpoint: '/admin/api/2025-07/graphql.json',
        data: {
          query: `mutation customerAddressDelete($customerId: ID!, $addressId: ID!) {
                    customerAddressDelete(customerId: $customerId, addressId: $addressId) {
                        deletedAddressId
                        userErrors {
                            field
                            message
                        }
                    }
                }`,
          variables: {
            customerId: input.customer_id,
            addressId: input.address_id,
          },
        },
        retries: 3,
      });

      const providerResponse = ProviderResponseSchema.parse(response.data);

      if (providerResponse.errors && providerResponse.errors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'graphql_error',
          message: providerResponse.errors.map(error => error.message).join('; '),
        });
      }

      const payload = providerResponse.data.customerAddressDelete;

      if (!payload) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: 'Customer or address not found. The customerAddressDelete mutation returned null.',
        });
      }

      if (payload.userErrors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'validation_error',
          message: payload.userErrors.map(error => error.message).join('; '),
        });
      }

      return {
        ...(payload.deletedAddressId != null && { deleted_address_id: payload.deletedAddressId }),
      };
    },
  });
}
