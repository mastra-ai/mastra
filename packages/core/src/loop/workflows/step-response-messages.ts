/**
 * Every step's `response.messages` holds the run's response so far, so a stored
 * step history repeats the conversation once per step. In a snapshot, each step
 * keeps only its messages from the first one that differs from the previous
 * step's list, plus how many it shares with that list.
 */
const SHARED_COUNT_KEY = '__sharedMessageCount';

type StepLike = { response?: { messages?: unknown[]; [SHARED_COUNT_KEY]?: number } };

const isPacked = (step: StepLike) => step?.response?.[SHARED_COUNT_KEY] !== undefined;

/** Copies of the steps that don't repeat messages of the step before them. */
export function packStepResponseMessages<T extends StepLike>(steps: T[]): T[] {
  if (steps.some(isPacked)) return steps;

  let previous: string[] = [];
  return steps.map(step => {
    const messages = step?.response?.messages;
    if (!Array.isArray(messages)) return step;

    const current = messages.map(message => JSON.stringify(message));
    let shared = 0;
    while (shared < current.length && shared < previous.length && current[shared] === previous[shared]) shared++;
    previous = current;
    if (shared === 0) return step;
    return { ...step, response: { ...step.response, messages: messages.slice(shared), [SHARED_COUNT_KEY]: shared } };
  });
}

/** Restores the full lists. Steps that were not packed are returned as they are. */
export function unpackStepResponseMessages<T extends StepLike>(steps: T[]): T[] {
  if (!steps.some(isPacked)) return steps;

  let previous: unknown[] = [];
  return steps.map(step => {
    if (!Array.isArray(step?.response?.messages)) return step;

    const { [SHARED_COUNT_KEY]: shared, ...response } = step.response;
    const messages = shared === undefined ? response.messages! : [...previous.slice(0, shared), ...response.messages!];
    previous = messages;
    return shared === undefined ? step : { ...step, response: { ...response, messages } };
  });
}
