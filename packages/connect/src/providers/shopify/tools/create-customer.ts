// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy, PlatformProxyRequest } from '../../../runtime/platform-proxy.js';

const AddressInputSchema = z.object({
  address1: z.string().optional(),
  address2: z.string().optional(),
  city: z.string().optional(),
  company: z.string().optional(),
  countryCode: z.string().optional(),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  phone: z.string().optional(),
  provinceCode: z.string().optional(),
  zip: z.string().optional(),
});

export const createCustomerInputSchema = z.object({
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  email: z.string().optional(),
  phone: z.string().optional(),
  tags: z.array(z.string()).optional(),
  addresses: z.array(AddressInputSchema).optional(),
  taxExempt: z.boolean().optional(),
  note: z.string().optional(),
  locale: z.string().optional(),
});

export const createCustomerOutputSchema = z.object({
  success: z.boolean(),
});

export function createCustomerTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_create_customer',
    description: 'Create a Shopify customer record.',
    inputSchema: createCustomerInputSchema,
    outputSchema: createCustomerOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof createCustomerOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const query = `
            mutation customerCreate($input: CustomerInput!) {
                customerCreate(input: $input) {
                    userErrors {
                        field
                        message
                    }
                }
            }
        `;

      const variables = {
        input: {
          ...(input.firstName !== undefined && { firstName: input.firstName }),
          ...(input.lastName !== undefined && { lastName: input.lastName }),
          ...(input.email !== undefined && { email: input.email }),
          ...(input.phone !== undefined && { phone: input.phone }),
          ...(input.tags !== undefined && { tags: input.tags }),
          ...(input.addresses !== undefined && { addresses: input.addresses }),
          ...(input.taxExempt !== undefined && { taxExempt: input.taxExempt }),
          ...(input.note !== undefined && { note: input.note }),
          ...(input.locale !== undefined && { locale: input.locale }),
        },
      };

      const config: PlatformProxyRequest = {
        // https://shopify.dev/docs/api/admin-graphql/2025-10/mutations/customerCreate
        endpoint: '/admin/api/2025-10/graphql.json',
        data: {
          query,
          variables,
        },
        retries: 1,
      };

      const response = await platformProxy.post(config);

      const BodySchema = z.object({
        data: z.object({
          customerCreate: z
            .object({
              userErrors: z.array(
                z.object({
                  field: z.union([z.string(), z.array(z.string())]).nullable(),
                  message: z.string(),
                }),
              ),
            })
            .nullable(),
        }),
        errors: z.array(z.unknown()).optional(),
      });

      const parsedBody = BodySchema.safeParse(response.data);
      if (!parsedBody.success) {
        throw new platformProxy.ActionError({
          type: 'provider_error',
          message: 'Unexpected response structure from Shopify',
        });
      }

      const body = parsedBody.data;

      if (body.errors && body.errors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'provider_error',
          message: 'GraphQL errors occurred during customer creation',
        });
      }

      if (!body.data.customerCreate) {
        throw new platformProxy.ActionError({
          type: 'provider_error',
          message: 'No customer creation response from Shopify',
        });
      }

      if (body.data.customerCreate.userErrors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'validation_error',
          message: body.data.customerCreate.userErrors.map(e => e.message).join(', '),
          errors: body.data.customerCreate.userErrors,
        });
      }

      return { success: true };
    },
  });
}
