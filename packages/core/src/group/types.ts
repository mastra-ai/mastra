import type { Agent } from '../agent';
import type { TracingContext } from '../observability';
import type { RequestContext } from '../request-context';
import type { Conversation } from './conversation';
import type { Router, StopCondition } from './routing';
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

export type Participation =
  | 'mention'
  | 'observe'
  | 'always'
  | ((message: ConversationMessage, context: readonly ConversationMessage[]) => Decision | Promise<Decision>);
export type Participants = Record<
  string,
  | Agent
  | {
      agent: Agent;
      participation?: Participation;
      /** How the agent posts. `text` (default): its text output is the post. `tool`: only `conversation_reply` calls post, one post each; a turn without a call is silent. */
      reply?: 'text' | 'tool';
    }
>;
export type Config = {
  groupId?: string;
  agents?: Agents;
  participants?: Participants;
  resolveAgent?: (id: string) => Promise<Agent>;
  /** Decides who must answer each post. Defaults to `routers.mentions()`. */
  router?: Router;
  /** Ends the agent turns a post triggers. Any condition stops them. Defaults to `maxTurns(8)`. */
  stopWhen?: StopCondition | StopCondition[];
};
export type State = { members: Record<string, string>; policies?: Record<string, string>; resolved?: boolean };
export type Turn = {
  signal?: AbortSignal;
  requestContext?: RequestContext;
  /** Parent span for this exchange. Without one, the conversation starts a root trace per post. */
  tracingContext?: TracingContext;
  onDelta?: (handle: string, text: string, room: Conversation, replace?: boolean) => void;
  onBranch?: (child: Conversation) => void;
};
export type Action = {
  kind: 'reply' | 'branch' | 'resolve' | 'report' | 'ask';
  content: string;
  target?: string;
};

export type Decision = 'wake' | 'persist' | 'ignore' | boolean;
export type Agents = Record<string, Agent>;
