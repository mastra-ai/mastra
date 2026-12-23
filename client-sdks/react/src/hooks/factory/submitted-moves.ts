import type { FactoryMoveAnswer } from '@mastra/client-js';

/**
 * Moves the server took on (`202` with an input id) and answers later on the project's feed
 * stream. The stream and the move are held by different parts of the page, so they meet here.
 */

/** A frame can beat the `202` it answers; this many answers are kept for a move that asks after. */
const KEPT_ANSWERS = 50;

const waiting = new Map<string, (answer: FactoryMoveAnswer | undefined) => void>();
const answered = new Map<string, FactoryMoveAnswer>();
/** How many times the feed stream connected; a move asked under one count and answered `202` under another may have missed its answer. */
let streamsSeen = 0;

/** The feed stream heard how a move ended. */
export function moveAnswered(answer: FactoryMoveAnswer): void {
  const tell = waiting.get(answer.inputId);
  if (tell) return tell(answer);
  answered.set(answer.inputId, answer);
  const oldest = answered.keys().next();
  if (answered.size > KEPT_ANSWERS && !oldest.done) answered.delete(oldest.value);
}

/**
 * The feed stream was down and is back: an answer sent meanwhile is lost, so every waiting move
 * stops waiting and the board is read instead.
 */
export function moveAnswersMayBeMissed(): void {
  streamsSeen += 1;
  for (const tell of [...waiting.values()]) tell(undefined);
}

/** Names the feed stream a move is asked under, for {@link awaitMoveAnswer} to tell a reconnect by. */
export function moveAnswerStream(): number {
  return streamsSeen;
}

/**
 * Waits for the answer to a submitted move. Nothing when none came within `waitMs` (the server
 * that took the move on may be gone) or the stream may have missed it: it reconnected while the
 * move waits, or since `askedUnder`, before the `202` got here.
 */
export function awaitMoveAnswer(
  inputId: string,
  waitMs: number,
  askedUnder = streamsSeen,
): Promise<FactoryMoveAnswer | undefined> {
  const early = answered.get(inputId);
  if (early) {
    answered.delete(inputId);
    return Promise.resolve(early);
  }
  if (askedUnder !== streamsSeen) return Promise.resolve(undefined);
  return new Promise(resolve => {
    const timer = setTimeout(() => tell(undefined), waitMs);
    const tell = (answer: FactoryMoveAnswer | undefined) => {
      clearTimeout(timer);
      waiting.delete(inputId);
      resolve(answer);
    };
    waiting.set(inputId, tell);
  });
}
