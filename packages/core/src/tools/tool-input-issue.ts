import type { ValidationError } from './validation';

/**
 * A problem the model wrapper found in a tool call it had to rewrite, which validation cannot see once the call is
 * left as sent. It travels on the call's `providerMetadata.mastra.toolInputIssue`, so it survives durable runs.
 */
export type ToolInputIssue =
  | { type: 'repeatedMapKey'; key: string }
  | { type: 'reservedMapKey'; key: string }
  | { type: 'ambiguousMap' }
  | { type: 'invalidMapEntry' };

const MAX_KEY_LENGTH = 100;

/**
 * Key on the options an agent passes to a built tool's `execute`, holding the call's provider metadata. A symbol, so
 * it is not part of the options a tool author sees.
 */
export const TOOL_CALL_PROVIDER_METADATA = Symbol('mastra.toolCallProviderMetadata');

/** Adds `issue` to a tool call's provider metadata, keeping everything already there. */
export function withToolInputIssue(
  providerMetadata: Record<string, unknown> | undefined,
  issue: ToolInputIssue,
): Record<string, unknown> {
  const mastra = providerMetadata?.mastra;
  const stored = 'key' in issue ? { type: issue.type, key: issue.key.slice(0, MAX_KEY_LENGTH + 1) } : issue;
  return {
    ...providerMetadata,
    mastra: { ...(mastra && typeof mastra === 'object' ? mastra : {}), toolInputIssue: stored },
  };
}

function readToolInputIssue(providerMetadata: unknown): ToolInputIssue | undefined {
  const issue = (providerMetadata as { mastra?: { toolInputIssue?: unknown } } | undefined)?.mastra?.toolInputIssue;
  if (!issue || typeof issue !== 'object') return undefined;
  const { type, key } = issue as { type?: unknown; key?: unknown };
  if (type === 'invalidMapEntry' || type === 'ambiguousMap') return { type };
  if ((type === 'repeatedMapKey' || type === 'reservedMapKey') && typeof key === 'string') return { type, key };
  return undefined;
}

/** The validation error for a tool call whose provider metadata carries an issue, written here, not by the provider. */
export function toolInputIssueError(providerMetadata: unknown, toolName: string): ValidationError | undefined {
  const issue = readToolInputIssue(providerMetadata);
  if (!issue) return undefined;
  const shownKey = (key: string) =>
    JSON.stringify(key.length > MAX_KEY_LENGTH ? `${key.slice(0, MAX_KEY_LENGTH)}…` : key);
  const problem =
    issue.type === 'repeatedMapKey'
      ? `The key ${shownKey(issue.key)} appears more than once in this map. Send each key once.`
      : issue.type === 'reservedMapKey'
        ? `The key ${shownKey(issue.key)} is reserved for the field of the same name. Set it there, not as a map entry.`
        : issue.type === 'ambiguousMap'
          ? 'Ambiguous input: the entries match both a map and a list.'
          : 'Each entry in this map must be an object with a string "key" and a "value".';
  return {
    error: true,
    message: `Tool input validation failed for ${toolName}. Please fix the following errors and try again:\n- ${problem}`,
    validationErrors: { errors: [problem], fields: {} },
  };
}

/** Whether a tool call's provider metadata carries an issue, so the call is rejected before it is scheduled. */
export function hasToolInputIssue(providerMetadata: unknown): boolean {
  return readToolInputIssue(providerMetadata) !== undefined;
}
