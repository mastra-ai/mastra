import type { ConversationMessage, Participation } from './types';

export type RouteInput = Readonly<{
  /** The post being routed: a human post, or an agent reply that may hand the turn on. */
  message: ConversationMessage;
  members: readonly string[];
  transcript: readonly ConversationMessage[];
  /** Agents that already answered during this exchange. */
  spoke: ReadonlySet<string>;
  participation: (handle: string) => Participation;
}>;

/**
 * Decides which members must answer a post. Observers are not routed here: they see every post
 * and decide for themselves through their participation policy.
 */
export type Router = (input: RouteInput) => string[] | Promise<string[]>;

const EVERYONE = new Set(['everyone', 'all', 'here']);

export function mentioned(text: string, members: readonly string[], self?: string) {
  const handles = Array.from(text.matchAll(/(?:^|[^\w@])@([a-z][a-z0-9_-]*)/gi), m => m[1]!.toLowerCase());
  const expanded = handles.flatMap(h => (EVERYONE.has(h) ? members : [h]));
  return [...new Set(expanded)].filter(h => h !== self && members.includes(h));
}

/**
 * Human posts go to @mentioned members (`@everyone` expands), then to members named in plain text,
 * then to the last agent who spoke, then to the first non-observer.
 * Agent replies hand off only through @mentions, and each agent answers at most once per exchange.
 */
export const defaultRouter: Router = ({ message, members, transcript, spoke, participation }) => {
  if (message.role === 'agent') return mentioned(message.content, members, message.sender).filter(h => !spoke.has(h));
  const handles = mentioned(message.content, members);
  if (handles.length) return handles;
  const words = new Set(message.content.toLowerCase().match(/[a-z][a-z0-9_-]*/g) ?? []);
  const everyone = [...EVERYONE].some(w => words.has(w));
  const named = members.filter(m => everyone || words.has(m));
  if (named.length) return named;
  const last = transcript.findLast(m => m.role === 'agent' && members.includes(m.sender))?.sender;
  const fallback = last ?? members.find(m => participation(m) === 'mention');
  return fallback ? [fallback] : [];
};
