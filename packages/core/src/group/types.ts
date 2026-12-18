import type { Agent } from '../agent';
import type { Classifier } from '../classifier';
import type { TracingContext } from '../observability';
import type { RequestContext } from '../request-context';
import type { Conversation } from './conversation';
import type { Router, StopCondition } from './routing';
import type { ReplyCheck } from './should-reply';
export type Link = Readonly<{ threadId: string; messageId: string }>;
export type ConversationMessage = Readonly<{
  id: string;
  role: 'human' | 'agent';
  sender: string;
  content: string;
  source?: Link;
  /** Task created or completed by this post. */
  taskId?: string;
}>;

/**
 * - `mention`: replies when addressed.
 * - `observe`: sees every post and decides whether to reply. A `shouldReply` check makes that call before the agent runs.
 * - `always`: replies to every post.
 */
export type Participation = 'mention' | 'observe' | 'always';
export type Participant = {
  agent: Agent;
  /** Defaults to `observe` when `shouldReply` is set, otherwise `mention`. */
  participation?: Participation;
  /** Decides whether an observer replies, before its agent runs. Addressed observers always reply. */
  shouldReply?: ReplyCheck;
  /** How the agent posts. `text` (default): its text output is the post. `tool`: only `group_reply` calls post, one post each; a turn without a call is silent. */
  reply?: 'text' | 'tool';
};
export type Participants = Record<string, Agent | Participant>;
export type Config = {
  groupId?: string;
  agents?: Agents;
  participants?: Participants;
  resolveAgent?: (id: string) => Promise<Agent>;
  /** Resolves classifier ids in stored reply checks. */
  resolveClassifier?: (id: string) => Classifier;
  /** Decides who must answer each post. Defaults to `routers.mentions()`. */
  router?: Router;
  /** Ends the agent turns a post triggers. Any condition stops them. Defaults to `maxTurns(8)`. */
  stopWhen?: StopCondition | StopCondition[];
  /** Run assigned tasks in their threads in the background, so the conversation takes new posts while assignees work. By default a post waits for the tasks it creates. */
  backgroundTasks?: boolean;
};
export type State = { handles: Record<string, string>; policies?: Record<string, string>; resolved?: boolean };
export type Turn = {
  signal?: AbortSignal;
  requestContext?: RequestContext;
  /** Parent span for this run. Without one, the conversation starts a root trace per post. */
  tracingContext?: TracingContext;
  onDelta?: (delta: { handle: string; text: string; conversation: Conversation; replace: boolean }) => void;
  onThread?: (child: Conversation) => void;
};
export type Action = {
  kind: 'reply' | 'thread' | 'resolve' | 'report' | 'ask';
  content: string;
  target?: string;
};

export type Agents = Record<string, Agent>;
