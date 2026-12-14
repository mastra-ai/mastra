import { z } from 'zod/v4';
import { createTool } from '../tools';
import type { TaskChange } from './tasks';
import type { Action } from './types';
export function actions(
  select: (action: Action) => void,
  child: boolean,
  observing: boolean,
  task: (change: TaskChange) => Promise<unknown>,
  handoff: (to: string, reason?: string) => void,
) {
  const content = z.string().trim().min(1);
  function post(kind: 'reply' | 'resolve' | 'report', description: string) {
    return createTool({
      id: `conversation_${kind}`,
      description,
      inputSchema: z.object({ content }),
      execute: async input => {
        select({ kind, content: input.content });
        return 'Selected';
      },
    });
  }
  function direct(kind: 'branch', description: string) {
    return createTool({
      id: `conversation_${kind}`,
      description,
      inputSchema: z.object({ content, target: z.string().regex(/^[a-z][a-z0-9_-]*$/) }),
      execute: async input => {
        select({ kind, target: input.target, content: input.content });
        return 'Selected';
      },
    });
  }
  return {
    conversation_task_create: createTool({
      id: 'conversation_task_create',
      description:
        'Add a task to the shared board for work someone commits to doing. Assign it to a participant handle to ask them to do it, or leave assignee empty to take it yourself.',
      inputSchema: z.object({
        content,
        activeForm: z.string().min(1).optional().describe("Present continuous form, e.g. 'Researching competitors'"),
        assignee: z
          .string()
          .regex(/^[a-z][a-z0-9_-]*$/)
          .optional(),
      }),
      execute: async input => task(input),
    }),
    conversation_task_update: createTool({
      id: 'conversation_task_update',
      description: 'Update a shared task you own. Include the result when completing it.',
      inputSchema: z.object({
        id: z.string().min(1),
        status: z.enum(['pending', 'in_progress', 'completed']),
        result: z.string().trim().min(1).optional(),
      }),
      execute: async input => task(input),
    }),
    conversation_handoff: createTool({
      id: 'conversation_handoff',
      description:
        'Give the next turn to another participant so they respond after you. Writing an @handle in your reply does not do this. Your reply is still posted.',
      inputSchema: z.object({
        to: z.string().regex(/^[a-z][a-z0-9_-]*$/),
        reason: z.string().trim().min(1).optional(),
      }),
      execute: async input => {
        handoff(input.to, input.reason);
        return 'Handed off';
      },
    }),
    conversation_branch: direct(
      'branch',
      'Open a separate thread about the latest message with target. Use only when asked to open a thread or when a sub-topic needs its own discussion. Include the issue and ask for a response.',
    ),
    ...(observing ? { conversation_reply: post('reply', 'Post a public response here.') } : {}),
    ...(child
      ? {
          conversation_report: post('report', 'Publish a summary to the parent without closing.'),
          conversation_resolve: post('resolve', 'Close this discussion and publish the final outcome to the parent.'),
        }
      : {}),
  };
}
