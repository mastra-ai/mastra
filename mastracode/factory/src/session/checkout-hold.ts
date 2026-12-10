import type { ProcessInputStepArgs, Processor } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';

const HOLD_ID = 'factory-checkout-hold';

// Sessions whose checkout a server-side operation is rewriting right now, by
// controller session id, each with the promise that settles when it is done.
// In-process, like the session's sandbox and its live run.
const holds = new Map<string, Promise<void>>();

/**
 * Take the session's checkout for a server-side operation that rewrites it,
 * such as following a rebase. Returns the function that gives it back, or
 * `null` when another operation already holds it. While it is held, every
 * agent step of the session waits in {@link FactoryCheckoutHoldProcessor}.
 *
 * Synchronous on purpose: a caller that checks the session is idle and takes
 * the hold without an `await` in between leaves no gap for a run to slip into.
 */
export function acquireCheckoutHold(sessionId: string): (() => void) | null {
  if (holds.has(sessionId)) return null;
  let settle!: () => void;
  const held = new Promise<void>(resolve => {
    settle = resolve;
  });
  holds.set(sessionId, held);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (holds.get(sessionId) === held) holds.delete(sessionId);
    settle();
  };
}

/** Resolves once nothing holds the session's checkout; at once when nothing does. */
export async function waitForCheckoutHold(sessionId: string): Promise<void> {
  // A second operation may take the hold as the first gives it back.
  for (let held = holds.get(sessionId); held; held = holds.get(sessionId)) await held;
}

function sessionIdFromContext(requestContext: RequestContext | undefined): string | null {
  if (!requestContext || typeof requestContext.get !== 'function') return null;
  const controller = requestContext.get('controller') as { sessionId?: unknown } | undefined;
  return typeof controller?.sessionId === 'string' && controller.sessionId ? controller.sessionId : null;
}

/**
 * Keeps the agent off a checkout that is being rewritten under it. It runs
 * before every model call, so a run that starts during the operation waits
 * before its first step, and with it before any tool call that could read,
 * edit or commit a half-moved tree.
 */
export class FactoryCheckoutHoldProcessor implements Processor<typeof HOLD_ID> {
  readonly id = HOLD_ID;

  async processInputStep(args: ProcessInputStepArgs): Promise<undefined> {
    const sessionId = sessionIdFromContext(args.requestContext);
    if (sessionId) await waitForCheckoutHold(sessionId);
    return undefined;
  }
}
