import type { ProcessInputStepArgs, Processor } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';

const HOLD_ID = 'factory-checkout-hold';

// Sessions whose checkout a server-side operation is rewriting right now, by
// controller session id, each with the promise that settles when it is done.
// In-process, like the session's sandbox and its live run: a run of the same
// session on another Factory process is not held, which is why the rebase route
// refuses deployments with several processes.
const holds = new Map<string, Promise<void>>();

export function isCheckoutHeld(sessionId: string): boolean {
  return holds.has(sessionId);
}

/**
 * Take the session's checkout for a server-side operation that rewrites it,
 * such as following a rebase. Returns the function that gives it back, or
 * `null` when another operation already holds it. While it is held, every
 * agent step of the session waits in {@link FactoryCheckoutHoldProcessor}, and
 * every tool call in {@link holdToolCallForCheckout}.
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

/**
 * Resolves once nothing holds the session's checkout; at once when nothing does.
 * With an `abortSignal` it also stops waiting as soon as the signal aborts, and
 * the caller must then check the signal: the checkout may still be held.
 */
export async function waitForCheckoutHold(sessionId: string, abortSignal?: AbortSignal): Promise<void> {
  // A second operation may take the hold as the first gives it back.
  for (let held = holds.get(sessionId); held; held = holds.get(sessionId)) {
    if (!abortSignal) {
      await held;
      continue;
    }
    if (abortSignal.aborted) return;
    let onAbort!: () => void;
    const aborted = new Promise<void>(resolve => {
      onAbort = resolve;
    });
    abortSignal.addEventListener('abort', onAbort, { once: true });
    await Promise.race([held, aborted]);
    abortSignal.removeEventListener('abort', onAbort);
  }
}

function sessionIdFromContext(requestContext: RequestContext | undefined): string | null {
  if (!requestContext || typeof requestContext.get !== 'function') return null;
  const controller = requestContext.get('controller') as { sessionId?: unknown } | undefined;
  return typeof controller?.sessionId === 'string' && controller.sessionId ? controller.sessionId : null;
}

/**
 * Keeps the agent off a checkout that is being rewritten under it. It runs
 * before every model call, so a run that starts during the operation waits
 * before its first step. A run can also reach a tool with no model call in
 * between; {@link holdToolCallForCheckout} covers that.
 */
export class FactoryCheckoutHoldProcessor implements Processor<typeof HOLD_ID> {
  readonly id = HOLD_ID;

  async processInputStep(args: ProcessInputStepArgs): Promise<undefined> {
    const sessionId = sessionIdFromContext(args.requestContext);
    // A stopped run stops waiting; its model call is then cancelled by the same signal.
    if (sessionId) await waitForCheckoutHold(sessionId, args.abortSignal);
    return undefined;
  }
}

/**
 * Keeps a tool call off a checkout that is being rewritten. Approving a tool
 * call a run stopped on resumes the run at that tool, with no model call
 * first, so the hold has to be checked here as well as before each step.
 *
 * A run stopped while its call waits here must not run the tool once the hold
 * is given back, so the call is refused instead.
 */
export async function holdToolCallForCheckout({ context }: { context: unknown }): Promise<void> {
  const { requestContext, abortSignal } = (context ?? {}) as {
    requestContext?: RequestContext;
    abortSignal?: AbortSignal;
  };
  const sessionId = sessionIdFromContext(requestContext);
  if (!sessionId || !holds.has(sessionId)) return;
  await waitForCheckoutHold(sessionId, abortSignal);
  if (abortSignal?.aborted) {
    throw new Error('The run was stopped while the session checkout was being updated, so this tool call did not run.');
  }
}
