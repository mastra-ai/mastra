import { z } from 'zod/v4';
import { createTool } from '../tools';
import { formatTaskCheckResult, formatTaskListResult, summarizeTaskCheck } from '../tools/builtin/task-tools';
import type { ConversationTask, TaskChange } from './tasks';
import type { Action } from './types';
export function actions(
  select: (action: Action) => void,
  child: boolean,
  observing: boolean,
  team: {
    change: (change: TaskChange) => Promise<ConversationTask[]>;
    list: () => ConversationTask[];
    /** Posts into a task's thread. */
    post?: (input: { id: string; content: string }) => Promise<void>;
  },
  handoff: (to: string, reason?: string) => void,
  reply?: (content: string) => void,
) {
  const content = z.string().trim().min(1);
  const handle = z.string().regex(/^[a-z][a-z0-9_-]*$/);
  function post(kind: 'reply' | 'resolve' | 'report' | 'ask', description: string) {
    return createTool({
      id: kind === 'ask' ? 'group_ask_human' : `conversation_${kind}`,
      description,
      inputSchema: z.object({ content }),
      execute: async input => {
        select({ kind, content: input.content });
        return 'Selected';
      },
    });
  }
  function direct(kind: 'thread', description: string) {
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
    group_task_create: createTool({
      id: 'group_task_create',
      description:
        'Add a task to the team board for work someone commits to doing. Assign it to a participant handle to ask them to do it, or leave assignee empty to take it yourself. The team board is shared; keep your own step-by-step checklist in task_write.',
      inputSchema: z.object({
        content: content.describe("Task description in imperative form (e.g., 'Research competitors')"),
        brief: content
          .optional()
          .describe("Full instructions for the assignee. Their thread opens with it; content stays the task's title."),
        briefing: z
          .enum(['thread', 'private'])
          .optional()
          .describe("'private' gives the brief only to the assignee and opens the thread with content instead"),
        activeForm: z.string().min(1).optional().describe("Present continuous form (e.g., 'Researching competitors')"),
        assignee: handle.optional().describe('Participant handle who should do it'),
      }),
      execute: async input => formatTaskListResult(await team.change(input)),
    }),
    group_task_update: createTool({
      id: 'group_task_update',
      description:
        'Update one team task by ID. Include only the fields that changed. When completing a task, put the full deliverable in result; it is posted to the conversation for you.',
      inputSchema: z
        .object({
          id: z.string().min(1).describe('Task ID returned by the team task tools'),
          activeForm: z.string().min(1).optional(),
          status: z.enum(['pending', 'in_progress', 'completed']).optional(),
          result: content.optional().describe('Deliverable, required when completing'),
        })
        .refine(i => i.activeForm ?? i.status ?? i.result, { message: 'Provide at least one field.' })
        .refine(i => i.status !== 'completed' || i.result, { message: 'Include result when completing.' }),
      execute: async input => formatTaskListResult(await team.change(input)),
    }),
    ...(team.post
      ? {
          group_task_post: createTool({
            id: 'group_task_post',
            description:
              "Post a message in another task's thread, for example review feedback for its assignee. The assignee answers there.",
            inputSchema: z.object({ id: z.string().min(1).describe('Task ID'), content }),
            execute: async input => {
              await team.post!(input);
              return 'Posted in the task thread';
            },
          }),
        }
      : {}),
    group_task_check: createTool({
      id: 'group_task_check',
      description: 'Read the team board: every task, its owner and status.',
      inputSchema: z.object({}),
      execute: async () => formatTaskCheckResult(summarizeTaskCheck(team.list())),
    }),
    group_handoff: createTool({
      id: 'group_handoff',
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
    group_thread: direct(
      'thread',
      'Open a separate thread about the latest message with target. Use only when asked to open a thread or when a sub-topic needs its own discussion. Include the issue and ask for a response.',
    ),
    ...(reply
      ? {
          group_reply: createTool({
            id: 'group_reply',
            description:
              'Post a message here. Each call is one post; call it again to post more. Your plain text is not posted.',
            inputSchema: z.object({ content }),
            execute: async input => {
              reply(input.content);
              return 'Posted';
            },
          }),
        }
      : observing
        ? { group_reply: post('reply', 'Post a public response here.') }
        : {}),
    ...(child
      ? {}
      : {
          group_ask_human: post(
            'ask',
            'Post a question for the humans and pause until one replies. Use only when you cannot continue without a human decision or missing information. Agents keep their turns until the answer arrives.',
          ),
        }),
    ...(child
      ? {
          group_report: post('report', 'Publish a summary to the parent without closing.'),
          group_resolve: post('resolve', 'Close this discussion and publish the final outcome to the parent.'),
        }
      : {}),
  };
}
