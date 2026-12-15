import type { BooleanQuestion, Classifier, ClassifierAnswers, ClassifierQuestions } from '../classifier';
import type { ConversationMessage, Decision, Participation } from './types';

const respond = {
  type: 'boolean',
  instructions:
    'The state is a group chat. Decide whether `participant` should speak now about `message`. ' +
    'Answer true only for a contradiction, a factual error, an unanswered question in its expertise, or a direct request. ' +
    'Answer false for agreement, small talk, or anything already handled.',
  criteria: { true: 'The participant should respond', false: 'The participant should stay quiet' },
} as const satisfies BooleanQuestion;
type Respond = { respond: typeof respond };

type Context = { handle: string; message: ConversationMessage; context: readonly ConversationMessage[] };

type Options<Q extends ClassifierQuestions> =
  | {
      /** Classifier built without questions. Asks a built-in `respond` question. */
      classifier: Classifier;
      /** Minimum probability of `respond` to wake the agent. Default: 0.5. */
      threshold?: number;
      decide?: never;
    }
  | {
      /** Classifier with its own questions. */
      classifier: Classifier<Q>;
      /** Maps the answers to a participation decision. */
      decide: (answers: ClassifierAnswers<Q>, context: Context) => Decision | Promise<Decision>;
      threshold?: never;
    };

/**
 * Participation that asks a decision model whether an agent should speak, instead of running the agent.
 * A quiet agent still receives the post in its private thread.
 */
export function classify<const Q extends ClassifierQuestions>(options: Options<Q>): Participation {
  return async (message, context, { handle }) => {
    const state = {
      participant: handle,
      message: { sender: message.sender, content: message.content },
      recent: context.slice(-10).map(({ sender, content }) => ({ sender, content })),
    };
    if (options.decide) {
      const { answers } = await options.classifier.decide({ state } as never);
      return options.decide(answers as ClassifierAnswers<Q>, { handle, message, context });
    }
    const { answers } = await (options.classifier as Classifier).decide<Respond>({
      state,
      questions: { respond },
    });
    return answers.respond.type === 'boolean' && answers.respond.probability >= (options.threshold ?? 0.5)
      ? 'wake'
      : 'persist';
  };
}
