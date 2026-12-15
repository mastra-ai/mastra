import type { Agent } from '../agent';
import type { Classifier } from '../classifier';
import type { TracingContext } from '../observability';
import type { RequestContext } from '../request-context';
import type { Conversation } from './conversation';
import type { Gate } from './gate';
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

/**
 * - `mention`: replies when addressed.
 * - `observe`: sees every post and decides whether to reply. A `gate` makes that call before the agent runs.
 * - `always`: replies to every post.
 */
export type Participation = 'mention' | 'observe' | 'always';
export type Participant = {
  agent: Agent;
  /** Defaults to `observe` when a gate is set, otherwise `mention`. */
  participation?: Participation;
  /** Decides whether an observer replies, before its agent runs. Addressed observers always reply. */
  gate?: Gate;
};
export type Participants = Record<string, Agent | Participant>;
export type Config = {
  groupId?: string;
  agents?: Agents;
  participants?: Participants;
  resolveAgent?: (id: string) => Promise<Agent>;
  /** Resolves classifier ids in stored gates. */
  resolveClassifier?: (id: string) => Classifier;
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

export type Agents = Record<string, Agent>;
