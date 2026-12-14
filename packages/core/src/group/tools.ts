import { z } from 'zod/v4';
import { createTool } from '../tools';
import type { Action } from './types';
export function actions(select: (action: Action) => void, child: boolean, observing: boolean) {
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
  function direct(kind: 'branch' | 'mention' | 'delegate', description: string) {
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
    conversation_mention: direct('mention', 'Ask another participant to respond here. Target is a bare handle.'),
    conversation_delegate: direct(
      'delegate',
      'Hand a request to another participant in this discussion, not a background job.',
    ),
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
