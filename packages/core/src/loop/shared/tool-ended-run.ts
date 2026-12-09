import type { RequestContext } from '../../request-context';

// Like delegation failures: the tool and the step that runs it share this live context, and the
// mark never goes on the wire. The durable tool-call step carries it to the next step as `endsRun`.
const ended = new WeakSet<RequestContext>();

/** Ends the run once the current step's tool calls settle, instead of calling the model again. */
export function endRunAfterStep(context: RequestContext): void {
  ended.add(context);
}

export function takeEndRunAfterStep(context: RequestContext | undefined): boolean {
  return !!context && ended.delete(context);
}
