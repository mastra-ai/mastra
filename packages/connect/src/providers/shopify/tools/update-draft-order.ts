// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const updateDraftOrderInputSchema = z.object({
  id: z.string().describe('The draft order ID. Example: gid://shopify/DraftOrder/1234567890'),
  input: z.record(z.string(), z.unknown()).describe('Partial DraftOrderInput fields to update'),
});

const UserErrorSchema = z.object({
  field: z.array(z.string()).optional(),
  message: z.string(),
});

const DraftOrderSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  status: z.string().optional(),
});

const DraftOrderUpdatePayloadSchema = z.object({
  draftOrderUpdate: z
    .object({
      draftOrder: DraftOrderSchema.nullable().optional(),
      userErrors: z.array(UserErrorSchema).optional(),
    })
    .nullable()
    .optional(),
});

const GraphQLResponseSchema = z.object({
  data: DraftOrderUpdatePayloadSchema.nullable().optional(),
  errors: z.array(z.record(z.string(), z.unknown())).optional(),
});

export const updateDraftOrderOutputSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  status: z.string().optional(),
  userErrors: z.array(UserErrorSchema).optional(),
});

export function updateDraftOrderTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_update_draft_order',
    description: 'Update a Shopify draft order.',
    inputSchema: updateDraftOrderInputSchema,
    outputSchema: updateDraftOrderOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof updateDraftOrderOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const query = `
            mutation draftOrderUpdate($id: ID!, $input: DraftOrderInput!) {
                draftOrderUpdate(id: $id, input: $input) {
                    draftOrder {
                        id
                        name
                        status
                    }
                    userErrors {
                        field
                        message
                    }
                }
            }
        `;

      const variables = {
        id: input.id,
        input: input.input,
      };

      // https://shopify.dev/docs/api/admin-graphql/2025-04/mutations/draftOrderUpdate
      const response = await platformProxy.post({
        endpoint: '/admin/api/2025-04/graphql.json',
        data: {
          query,
          variables,
        },
        headers: {
          'Content-Type': 'application/json',
        },
        retries: 3,
      });

      const graphqlResponse = GraphQLResponseSchema.safeParse(response.data);
      if (!graphqlResponse.success) {
        throw new platformProxy.ActionError({
          type: 'invalid_response',
          message: 'Failed to parse GraphQL response',
          errors: graphqlResponse.error.issues,
        });
      }

      if (graphqlResponse.data.errors && graphqlResponse.data.errors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'graphql_error',
          message: 'GraphQL returned errors',
          errors: graphqlResponse.data.errors,
        });
      }

      const payload = graphqlResponse.data.data;
      if (!payload) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: 'Draft order update response was empty',
        });
      }

      const draftOrderUpdate = payload.draftOrderUpdate;
      if (!draftOrderUpdate) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: 'Draft order update data was not found in the response',
        });
      }

      const userErrors = draftOrderUpdate.userErrors ?? [];
      if (userErrors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'user_errors',
          message: 'Shopify returned user errors while updating the draft order',
          userErrors: userErrors,
        });
      }

      const draftOrder = draftOrderUpdate.draftOrder;
      if (!draftOrder) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: 'Updated draft order was not found in the response',
        });
      }

      return {
        id: draftOrder.id,
        name: draftOrder.name,
        status: draftOrder.status,
        userErrors: userErrors,
      };
    },
  });
}
