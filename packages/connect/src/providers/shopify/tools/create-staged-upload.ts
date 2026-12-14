// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

const StagedUploadResourceEnum = z.enum([
  'BULK_MUTATION_VARIABLES',
  'COLLECTION_IMAGE',
  'DISPUTE_FILE_UPLOAD',
  'FILE',
  'IMAGE',
  'MODEL_3D',
  'RETURN_LABEL',
  'SHOP_IMAGE',
  'URL_REDIRECT_IMPORT',
  'VIDEO',
  'PRODUCT_IMAGE',
]);

const StagedUploadInputSchema = z.object({
  filename: z.string().describe('The file name and extension. Example: "product-hero-image.jpg"'),
  mimeType: z.string().describe('The file MIME type. Example: "image/jpeg"'),
  resource: StagedUploadResourceEnum.describe('The intended Shopify resource type. Example: "IMAGE"'),
  fileSize: z.string().optional().describe('The file size in bytes. Required for VIDEO and MODEL_3D resources.'),
  httpMethod: z.enum(['POST', 'PUT']).optional().describe('The HTTP method for the upload request. Defaults to PUT.'),
});

export const createStagedUploadInputSchema = z.object({
  uploads: z.array(StagedUploadInputSchema).describe('Array of staged upload inputs.'),
});

const StagedUploadParameterSchema = z.object({
  name: z.string(),
  value: z.string(),
});

const StagedMediaUploadTargetSchema = z.object({
  url: z.string(),
  resourceUrl: z.string().optional(),
  parameters: z.array(StagedUploadParameterSchema),
});

const UserErrorSchema = z.object({
  field: z.array(z.string()).optional(),
  message: z.string(),
});

const StagedUploadsCreatePayloadSchema = z.object({
  stagedTargets: z.array(StagedMediaUploadTargetSchema).optional(),
  userErrors: z.array(UserErrorSchema),
});

const GraphQlResponseSchema = z.object({
  data: z.object({
    stagedUploadsCreate: StagedUploadsCreatePayloadSchema,
  }),
  errors: z.array(z.unknown()).optional(),
});

export const createStagedUploadOutputSchema = z.object({
  stagedTargets: z.array(
    z.object({
      url: z.string(),
      resourceUrl: z.string().optional(),
      parameters: z.array(
        z.object({
          name: z.string(),
          value: z.string(),
        }),
      ),
    }),
  ),
});

export function createStagedUploadTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_create_staged_upload',
    description: 'Request staged upload targets before uploading files to Shopify.',
    inputSchema: createStagedUploadInputSchema,
    outputSchema: createStagedUploadOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof createStagedUploadOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const query = `
            mutation stagedUploadsCreate($input: [StagedUploadInput!]!) {
                stagedUploadsCreate(input: $input) {
                    stagedTargets {
                        url
                        resourceUrl
                        parameters {
                            name
                            value
                        }
                    }
                    userErrors {
                        field
                        message
                    }
                }
            }
        `;

      const variables = {
        input: input.uploads.map(upload => ({
          filename: upload.filename,
          mimeType: upload.mimeType,
          resource: upload.resource,
          ...(upload.fileSize !== undefined && { fileSize: upload.fileSize }),
          ...(upload.httpMethod !== undefined && { httpMethod: upload.httpMethod }),
        })),
      };

      // https://shopify.dev/docs/api/admin-graphql/2026-04/mutations/stagedUploadsCreate
      const response = await platformProxy.post({
        endpoint: 'admin/api/2026-04/graphql.json',
        data: {
          query,
          variables,
        },
        retries: 3,
      });

      const parsed = GraphQlResponseSchema.parse(response.data);
      const payload = parsed.data.stagedUploadsCreate;

      if (payload.userErrors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'provider_error',
          message: 'Shopify returned userErrors from stagedUploadsCreate.',
          userErrors: payload.userErrors,
        });
      }

      if (!payload.stagedTargets) {
        throw new platformProxy.ActionError({
          type: 'missing_data',
          message: 'No staged targets were returned from Shopify.',
        });
      }

      return {
        stagedTargets: payload.stagedTargets.map(target => ({
          url: target.url,
          ...(target.resourceUrl !== undefined && { resourceUrl: target.resourceUrl }),
          parameters: target.parameters.map(param => ({
            name: param.name,
            value: param.value,
          })),
        })),
      };
    },
  });
}
