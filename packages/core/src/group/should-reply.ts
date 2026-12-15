import { z } from 'zod/v4';
import type { Agent } from '../agent';
import type { BooleanQuestion, Classifier, ClassifierAnswers, ClassifierQuestions } from '../classifier';
import type { ConversationMessage } from './types';

/** What a reply check sees when deciding whether an observer replies. */
export type ReplyCheckInput = {
  handle: string;
  /** The observer's agent description. */
  description?: string;
  message: ConversationMessage;
  /** Messages before `message`, newest last. */
  recent: readonly ConversationMessage[];
};

/** Asks a classifier the built-in question: should this participant reply? */
export type ClassifierReplyCheck = {
  /** A classifier, or the id of one registered on Mastra. */
  classifier: Classifier | string;
  /** When this participant should reply, added to the built-in question. */
  criteria?: string;
  /** Lowest probability that still counts as a reply. Default: 0.5. */
  minProbability?: number;
  /** How many earlier messages the classifier sees. Default: 10. */
  contextMessages?: number;
};

/** Asks a classifier its own questions and maps the answers to a reply. Build one with `replyWhen()`. */
export type MappedReplyCheck<Q extends ClassifierQuestions = ClassifierQuestions> = {
  classifier: Classifier<Q>;
  map: (answers: ClassifierAnswers<Q>, input: ReplyCheckInput) => boolean | Promise<boolean>;
  contextMessages?: number;
};

/** Decides whether an observer replies to a post, before its agent runs. */
export type ReplyCheck =
  | ClassifierReplyCheck
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  | MappedReplyCheck<any>
  | ((input: ReplyCheckInput) => boolean | Promise<boolean>);

/** A reply check that can be stored with a group: a registered classifier id and the built-in question. */
export const storedReplyCheckSchema = z.object({
  classifier: z.string().min(1),
  criteria: z.string().optional(),
  minProbability: z.number().min(0).max(1).optional(),
  contextMessages: z.number().int().min(0).optional(),
});
export type StoredReplyCheck = z.infer<typeof storedReplyCheckSchema>;

export type ReplyCheckResult = { reply: boolean; probability?: number };

/** Replies when `map` returns true for the classifier's answers. Types `answers` from the classifier's questions. */
export function replyWhen<Q extends ClassifierQuestions>(
  classifier: Classifier<Q>,
  map: MappedReplyCheck<Q>['map'],
  options: { contextMessages?: number } = {},
): MappedReplyCheck<Q> {
  return { classifier, map, ...options };
}

export function isStoredReplyCheck(check: ReplyCheck): check is StoredReplyCheck {
  return typeof check === 'object' && typeof check.classifier === 'string';
}

const replyQuestion = (criteria?: string) =>
  ({
    type: 'boolean',
    instructions:
      'The state is a group chat. `participant` is an agent described by `description`. ' +
      'Decide whether it should reply to `message` now. ' +
      'Answer true for a contradiction, a factual error, an unanswered question in its area, or a direct request. ' +
      'Answer false for agreement, small talk, or anything already handled.' +
      (criteria ? ` ${criteria}` : ''),
    criteria: { true: 'The participant should reply', false: 'The participant should not reply' },
  }) as const satisfies BooleanQuestion;

export async function checkReply(
  check: ReplyCheck,
  {
    agent,
    handle,
    message,
    context,
  }: { agent: Agent; handle: string; message: ConversationMessage; context: readonly ConversationMessage[] },
  resolveClassifier?: (id: string) => Classifier,
): Promise<ReplyCheckResult> {
  const count = typeof check === 'function' ? 10 : (check.contextMessages ?? 10);
  const prior = context.filter(m => m.id !== message.id);
  const input: ReplyCheckInput = {
    handle,
    description: agent.getDescription() || undefined,
    message,
    recent: count ? prior.slice(-count) : [],
  };
  if (typeof check === 'function') return { reply: await check(input) };

  const state = {
    participant: input.handle,
    ...(input.description && { description: input.description }),
    message: { sender: message.sender, content: message.content },
    recent: input.recent.map(({ sender, content }) => ({ sender, content })),
  };
  if ('map' in check) {
    const { answers } = await check.classifier.decide({ state });
    return { reply: await check.map(answers, input) };
  }
  const classifier = typeof check.classifier === 'string' ? resolveClassifier?.(check.classifier) : check.classifier;
  if (!classifier) throw new Error(`Unknown classifier: ${check.classifier}`);
  const { answers } = await classifier.decide({ state, questions: { reply: replyQuestion(check.criteria) } });
  const probability = answers.reply.type === 'boolean' ? answers.reply.probability : 0;
  return { reply: probability >= (check.minProbability ?? 0.5), probability };
}
