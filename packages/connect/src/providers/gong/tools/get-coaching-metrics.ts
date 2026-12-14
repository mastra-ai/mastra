// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getCoachingMetricsInputSchema = z.object({
  workspaceId: z.string().optional().describe('The workspace ID. Example: "7273476131570014205"'),
  managerId: z.string().optional().describe('The manager user ID. Example: "7254376376091929519"'),
  from: z
    .string()
    .optional()
    .describe('Association time filter start - ISO 8601 format. Example: "2026-01-01T00:00:00Z"'),
  to: z.string().optional().describe('Association time filter end - ISO 8601 format. Example: "2026-06-01T00:00:00Z"'),
});

const CoachingUserSchema = z.object({
  id: z.string(),
  emailAddress: z.string().nullish(),
  firstName: z.string().nullish(),
  lastName: z.string().nullish(),
  title: z.string().nullish(),
});

const CoachingRepDataSchema = z.object({
  report: CoachingUserSchema.nullable(),
  metrics: z.record(z.string(), z.array(z.string())).nullish(),
});

const CoachingMetricsDataSchema = z.object({
  manager: CoachingUserSchema.nullable(),
  directReportsMetrics: z.array(CoachingRepDataSchema).nullish(),
});

const ProviderResponseSchema = z.object({
  requestId: z.string().optional(),
  coachingData: z.array(CoachingMetricsDataSchema).nullish(),
});

export const getCoachingMetricsOutputSchema = z.object({
  requestId: z.string().optional(),
  coachingData: z.array(CoachingMetricsDataSchema).nullish(),
});

const UnavailableErrorSchema = z.object({
  status: z.union([z.literal(401), z.literal(404)]),
});

const UnavailableErrorResponseSchema = z.object({
  response: z.object({
    status: z.union([z.literal(401), z.literal(404)]),
  }),
});

function isUnavailableError(error: unknown): boolean {
  if (UnavailableErrorSchema.safeParse(error).success) {
    return true;
  }
  if (UnavailableErrorResponseSchema.safeParse(error).success) {
    return true;
  }
  return false;
}

export function getCoachingMetricsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_get_coaching_metrics',
    description: 'Retrieve all coaching metrics from Gong.',
    inputSchema: getCoachingMetricsInputSchema,
    outputSchema: getCoachingMetricsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getCoachingMetricsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // @allowTryCatch - Gong coaching endpoint is plan-gated and returns 404 on standard accounts.
      // We handle this gracefully by returning an empty coachingData array instead of hard-failing.
      try {
        const response = await platformProxy.get({
          // https://help.gong.io/apidocs/list-all-coaching-metrics-v2coaching-1
          endpoint: '/v2/coaching',
          params: {
            ...(input.workspaceId && { 'workspace-id': input.workspaceId }),
            ...(input.managerId && { 'manager-id': input.managerId }),
            ...(input.from && { from: input.from }),
            ...(input.to && { to: input.to }),
          },
          retries: 3,
        });

        if (response.status === 401 || response.status === 404) {
          return {
            coachingData: [],
          };
        }

        const providerResponse = ProviderResponseSchema.parse(response.data);
        return {
          requestId: providerResponse.requestId,
          coachingData: providerResponse.coachingData,
        };
      } catch (error) {
        if (isUnavailableError(error)) {
          return {
            coachingData: [],
          };
        }
        throw error;
      }
    },
  });
}
