// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const askEntityInputSchema = z.object({
  entityType: z.enum(['Account', 'Deal', 'Contact', 'Lead']).describe('Type of Gong entity. Example: "Account"'),
  entityId: z.string().describe('ID of the entity. Example: "123"'),
  question: z.string().describe('Natural language question about the entity. Example: "What is the deal status?"'),
});

const ProviderResponseSchema = z
  .object({
    answer: z.string().nullish(),
    response: z.string().nullish(),
  })
  .passthrough();

export const askEntityOutputSchema = z.object({
  answer: z.string().describe('AI-generated answer to the question.').nullable(),
});

export function askEntityTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_ask_entity',
    description: 'Ask a natural language question about a Gong entity using AI.',
    inputSchema: askEntityInputSchema,
    outputSchema: askEntityOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof askEntityOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // @allowTryCatch: The ask-entity endpoint is a Beta feature that may be plan-gated.
      // The upstream template resolved a 405 with a canned answer string an agent
      // could mistake for a real AI answer; the generator (adaptGongAskEntity)
      // replaces both canned returns with a typed feature_not_available error.
      try {
        // https://help.gong.io/docs/what-the-gong-api-provides
        const response = await platformProxy.post({
          endpoint: '/v2/entities/ask-entity',
          data: {
            entityType: input.entityType,
            entityId: input.entityId,
            question: input.question,
          },
          retries: 3,
        });

        // The test mock returns the response object even on 4xx status codes.
        if (response && typeof response === 'object' && 'status' in response && response.status === 405) {
          throw new platformProxy.ActionError({
            type: 'feature_not_available',
            message: 'Gong ask-entity (AI entity insights) is not available on this account (HTTP 405).',
            status: 405,
          });
        }

        const providerData = ProviderResponseSchema.parse(response.data);

        const answer = providerData.answer || providerData.response || '';
        if (!answer) {
          throw new platformProxy.ActionError({
            type: 'empty_response',
            message: 'The AI response did not contain an answer.',
          });
        }

        return {
          answer,
        };
      } catch (error) {
        if (error && typeof error === 'object' && 'status' in error && error.status === 405) {
          throw new platformProxy.ActionError({
            type: 'feature_not_available',
            message: 'Gong ask-entity (AI entity insights) is not available on this account (HTTP 405).',
            status: 405,
          });
        }

        throw error;
      }
    },
  });
}
