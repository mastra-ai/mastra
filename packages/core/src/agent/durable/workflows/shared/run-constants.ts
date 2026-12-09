import type { BaseIterationState } from './schemas';

/** Values fixed for the whole run that steps read but never change. */
export type RunConstants = Pick<
  BaseIterationState,
  'initialUntaggedSystemMessages' | 'toolsMetadata' | 'agentSpanData'
>;

const RUN_CONSTANT_KEYS = ['initialUntaggedSystemMessages', 'toolsMetadata', 'agentSpanData'] as const;

/**
 * Where the run's constants live. The durable loop seeds them into workflow state once
 * (`init-iteration-state`), so they are stored once instead of travelling with every step's payload
 * and event (COR-1716). Runs started by earlier versions, and the Inngest loop, keep them on the
 * iteration state.
 */
export async function loadRunConstants(
  params: { getState(keys?: readonly string[]): Promise<unknown> },
  iterationState: unknown,
): Promise<RunConstants> {
  const stored = (await params.getState(RUN_CONSTANT_KEYS)) as RunConstants | undefined;
  const carried = iterationState as RunConstants | undefined;
  return {
    initialUntaggedSystemMessages: stored?.initialUntaggedSystemMessages ?? carried?.initialUntaggedSystemMessages,
    toolsMetadata: stored?.toolsMetadata ?? carried?.toolsMetadata,
    agentSpanData: stored?.agentSpanData ?? carried?.agentSpanData,
  };
}
