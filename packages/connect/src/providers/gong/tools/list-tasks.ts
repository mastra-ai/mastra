// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const listTasksInputSchema = z.object({
  userId: z.string().describe('The Gong user ID who owns the tasks. Example: 1597409306735779049'),
  workspaceId: z.string().optional().describe('The workspace ID the tasks are in. Example: 7273476131570014205'),
  types: z
    .array(z.enum(['FLOW', 'MANUAL']))
    .optional()
    .describe('Filter by task creation type. Defaults to both.'),
  taskAction: z
    .array(z.enum(['CALL']))
    .optional()
    .describe('Filter by task action. Defaults to [CALL].'),
  status: z
    .array(z.enum(['OPEN', 'DONE', 'DISMISSED']))
    .optional()
    .describe('Filter by task status. Defaults to [OPEN].'),
});

const ProviderTaskSchema = z
  .object({
    id: z.union([z.string(), z.number()]).transform(String).optional(),
    userId: z.union([z.string(), z.number()]).transform(String).nullish(),
    created: z.string().nullish(),
    updated: z.string().nullish(),
    status: z.string().nullish(),
    type: z.string().nullish(),
    actions: z.array(z.string()).nullish(),
    dueDate: z.string().nullish(),
    title: z.string().nullish(),
  })
  .passthrough();

const ProviderResponseSchema = z
  .object({
    requestId: z.string().optional(),
    tasks: z.array(z.unknown()).nullish(),
  })
  .passthrough();

const OutputTaskSchema = z
  .object({
    id: z.string().optional(),
    userId: z.string().nullish(),
    created: z.string().nullish(),
    updated: z.string().nullish(),
    status: z.string().nullish(),
    type: z.string().nullish(),
    actions: z.array(z.string()).nullish(),
    dueDate: z.string().nullish(),
    title: z.string().nullish(),
  })
  .passthrough();

export const listTasksOutputSchema = z.object({
  items: z.array(OutputTaskSchema).nullable(),
});

export function listTasksTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_list_tasks',
    description: 'List tasks for the current Gong user.',
    inputSchema: listTasksInputSchema,
    outputSchema: listTasksOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listTasksOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const filter: Record<string, unknown> = {
        userId: input['userId'],
        types: input['types'] || ['MANUAL', 'FLOW'],
        taskAction: input['taskAction'] || ['CALL'],
        status: input['status'] || ['OPEN'],
      };
      if (input['workspaceId'] !== undefined) {
        filter['workspaceId'] = input['workspaceId'];
      }
      const body: Record<string, unknown> = {
        filter: filter,
      };

      let response;
      // @allowTryCatch The Gong tasks endpoint may be unavailable (401 missing scope or 500 server error)
      // on accounts without the appropriate plan or feature. Return an empty result rather than crashing.
      try {
        response = await platformProxy.post({
          // https://help.gong.io/apidocs/list-users-tasks-v2tasks-1.md
          endpoint: '/v2/tasks',
          data: body,
          retries: 3,
        });
      } catch (err) {
        if (err && typeof err === 'object' && 'status' in err && err.status === 401) {
          throw new platformProxy.ActionError({
            type: 'missing_scope',
            message:
              "The connection does not have the 'api:tasks:read' scope enabled. Re-authenticate with the required scope to use this action.",
          });
        }
        if (err && typeof err === 'object' && 'status' in err && err.status === 500) {
          return {
            items: [],
          };
        }
        throw err;
      }

      const providerResponse = ProviderResponseSchema.parse(response.data);

      const tasks = providerResponse.tasks || [];
      const parsedTasks = tasks.map(task => {
        const parsed = ProviderTaskSchema.safeParse(task);
        if (!parsed.success) {
          return {};
        }
        return parsed.data;
      });

      return {
        items: parsedTasks,
      };
    },
  });
}
