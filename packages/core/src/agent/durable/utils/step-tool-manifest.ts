/**
 * Where a tool offered to the model for one step came from. Saved with each tool
 * call so the tool step, possibly on another process, knows what was offered.
 */
export type StepToolOrigin = 'agent' | 'client' | 'prepareStep' | `toolset:${string}` | `processor:${string}`;

/** `PrepareStepProcessor.id`: the durable step runs `prepareStep` as an input processor. */
export const PREPARE_STEP_PROCESSOR_ID = 'prepare-step';

export function buildStepToolManifest(args: {
  tools: Record<string, unknown> | undefined;
  processorOrigins: Readonly<Record<string, string>> | undefined;
  toolsetToolOwners: Readonly<Record<string, string>> | undefined;
  clientToolNames: readonly string[] | undefined;
}): Record<string, StepToolOrigin> {
  const clientNames = new Set(args.clientToolNames);
  const manifest: Record<string, StepToolOrigin> = {};
  for (const name of Object.keys(args.tools ?? {})) {
    const processorId = args.processorOrigins?.[name];
    const toolsetName = args.toolsetToolOwners?.[name];
    manifest[name] = processorId
      ? processorId === PREPARE_STEP_PROCESSOR_ID
        ? 'prepareStep'
        : `processor:${processorId}`
      : clientNames.has(name)
        ? 'client'
        : toolsetName !== undefined
          ? `toolset:${toolsetName}`
          : 'agent';
  }
  return manifest;
}

/** Names an origin for an error message, e.g. `processor "adds-note"`. */
export function describeStepToolOrigin(origin: string): string {
  if (origin.startsWith('processor:')) return `processor "${origin.slice('processor:'.length)}"`;
  if (origin.startsWith('toolset:')) return `toolset "${origin.slice('toolset:'.length)}"`;
  if (origin === 'prepareStep') return 'prepareStep';
  if (origin === 'client') return 'the caller as a client tool';
  return 'the agent';
}
