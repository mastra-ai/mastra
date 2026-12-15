import { z } from 'zod/v4';
import type { Agent } from '../agent';
import type { BooleanQuestion, Classifier, ClassifierAnswers, ClassifierQuestions } from '../classifier';
import type { ConversationMessage } from './types';

/** What a gate sees when deciding whether an observer replies. */
export type GateInput = {
  handle: string;
  /** The observer's agent description, so the gate knows what it is good at. */
  description?: string;
  message: ConversationMessage;
  /** Messages before `message`, newest last, limited to the gate's window. */
  recent: readonly ConversationMessage[];
};

type Common = {
  /** How many earlier messages the classifier sees. Default: 10. */
  window?: number;
};

/** Uses the built-in `respond` question. Stored groups can reference a registered classifier by id. */
export type RespondGate = Common & {
  classifier: Classifier | string;
  /** Extra guidance for when this observer should reply, added to the built-in question. */
  instructions?: string;
  /** Minimum probability of `respond` for the observer to reply. Default: 0.5. */
  threshold?: number;
  decide?: never;
};

/** Uses a classifier's own questions and maps the answers to reply or not. */
export type CustomGate<Q extends ClassifierQuestions> = Common & {
  classifier: Classifier<Q>;
  decide: (answers: ClassifierAnswers<Q>, input: GateInput) => boolean | Promise<boolean>;
  instructions?: never;
  threshold?: never;
};

/** Decides whether an observer replies to a post. Without a gate, an observer runs on every post. */
export type Gate =
  | RespondGate
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  | CustomGate<any>
  | ((input: GateInput) => boolean | Promise<boolean>);

/** The stored form of a gate: a registered classifier id and the built-in question. */
export const gateSpecSchema = z.object({
  classifier: z.string().min(1),
  instructions: z.string().optional(),
  threshold: z.number().min(0).max(1).optional(),
  window: z.number().int().min(0).optional(),
});
export type GateSpec = z.infer<typeof gateSpecSchema>;

export type GateResult = { respond: boolean; probability?: number };

const respondQuestion = (instructions?: string) =>
  ({
    type: 'boolean',
    instructions:
      'The state is a group chat. `participant` is an agent described by `description`. ' +
      'Decide whether it should reply to `message` now. ' +
      'Answer true for a contradiction, a factual error, an unanswered question in its area, or a direct request. ' +
      'Answer false for agreement, small talk, or anything already handled.' +
      (instructions ? ` ${instructions}` : ''),
    criteria: { true: 'The participant should reply', false: 'The participant should not reply' },
  }) as const satisfies BooleanQuestion;

/** Builds a gate in a group participant entry. */
export function gate<const Q extends ClassifierQuestions>(options: CustomGate<Q>): CustomGate<Q>;
export function gate(options: RespondGate): RespondGate;
export function gate(options: Gate): Gate {
  return options;
}

export function isGateSpec(value: Gate): value is GateSpec {
  return typeof value === 'object' && typeof value.classifier === 'string';
}

export async function runGate(
  gate: Gate,
  {
    agent,
    handle,
    message,
    context,
  }: { agent: Agent; handle: string; message: ConversationMessage; context: readonly ConversationMessage[] },
  resolveClassifier?: (id: string) => Classifier,
): Promise<GateResult> {
  const window = typeof gate === 'function' ? 10 : (gate.window ?? 10);
  const prior = context.filter(m => m.id !== message.id);
  const input: GateInput = {
    handle,
    description: agent.getDescription() || undefined,
    message,
    recent: window ? prior.slice(-window) : [],
  };
  if (typeof gate === 'function') return { respond: await gate(input) };

  const state = {
    participant: input.handle,
    ...(input.description && { description: input.description }),
    message: { sender: message.sender, content: message.content },
    recent: input.recent.map(({ sender, content }) => ({ sender, content })),
  };
  if (gate.decide) {
    const { answers } = await gate.classifier.decide({ state });
    return { respond: await gate.decide(answers, input) };
  }
  const classifier = typeof gate.classifier === 'string' ? resolveClassifier?.(gate.classifier) : gate.classifier;
  if (!classifier) throw new Error(`Unknown classifier: ${gate.classifier}`);
  const { answers } = await classifier.decide({ state, questions: { respond: respondQuestion(gate.instructions) } });
  const probability = answers.respond.type === 'boolean' ? answers.respond.probability : 0;
  return { respond: probability >= (gate.threshold ?? 0.5), probability };
}
