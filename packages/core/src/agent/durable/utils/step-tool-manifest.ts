import { formatToolName } from '../../tool-name';

/**
 * Where a tool offered to the model for one step came from. Saved with each tool
 * call so the tool step, possibly on another process, knows what was offered.
 */
export type StepToolOrigin = 'agent' | 'client' | 'prepareStep' | `toolset:${string}` | `processor:${string}`;

/** `PrepareStepProcessor.id`: the durable step runs `prepareStep` as an input processor. */
export const PREPARE_STEP_PROCESSOR_ID = 'prepare-step';

/**
 * Builds the manifest from the step's tools, which are keyed by formatted name, so toolset
 * and client names (saved as registered) are formatted before matching. Tools hidden by the
 * step's `activeTools` were not offered and are left out.
 */
export function buildStepToolManifest(args: {
  tools: Record<string, unknown> | undefined;
  activeTools?: readonly string[] | null;
  processorOrigins: Readonly<Record<string, string>> | undefined;
  toolsetToolOwners: Readonly<Record<string, string>> | undefined;
  clientToolNames: readonly string[] | undefined;
}): Record<string, StepToolOrigin> {
  const clientNames = new Set(args.clientToolNames?.map(formatToolName));
  const toolsetOwners = new Map(
    Object.entries(args.toolsetToolOwners ?? {}).map(([name, toolset]) => [formatToolName(name), toolset]),
  );
  const manifest: Record<string, StepToolOrigin> = {};
  for (const name of Object.keys(args.tools ?? {})) {
    if (args.activeTools && !args.activeTools.includes(name)) continue;
    const processorId = args.processorOrigins?.[name];
    const toolsetName = toolsetOwners.get(name);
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
export function describeStepToolOrigin(origin: StepToolOrigin): string {
  if (origin.startsWith('processor:')) return `processor "${origin.slice('processor:'.length)}"`;
  if (origin.startsWith('toolset:')) return `toolset "${origin.slice('toolset:'.length)}"`;
  if (origin === 'prepareStep') return 'prepareStep';
  if (origin === 'client') return 'the caller as a client tool';
  return 'the agent';
}
