/**
 * How a phase's exit tool call ended. An exit tool approves or refuses; a call that throws (or
 * returns an error) is neither and reports nothing, so the agent may call it again.
 */

/** The result an exit tool returns to say how its call ended. */
export interface FactoryExitResult {
  factoryExit: 'approved' | 'refused';
  reason: string;
  /** Markdown the next phase's session needs, such as review findings. */
  details?: string;
  /** The full SHA of the commit the call was made at. */
  headSha?: string;
  /** On a refusal, the outcome it reports in place of the phase's `exitTool.refused`. */
  outcome?: string;
}

/** An exit tool's result: the call approved what the phase was waiting for. */
export function exitApproved(result: Omit<FactoryExitResult, 'factoryExit' | 'outcome'>): FactoryExitResult {
  return { factoryExit: 'approved', ...result };
}

/**
 * An exit tool's result: the call refused. The phase reports its `exitTool.refused` outcome, or
 * `outcome` when given; with neither, the card stays and the agent goes on.
 */
export function exitRefused(result: Omit<FactoryExitResult, 'factoryExit'>): FactoryExitResult {
  return { factoryExit: 'refused', ...result };
}

const PLAN_APPROVED = 'Plan approved.';
const PLAN_REFUSED = 'Plan was not approved';

function resultText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const content = (value as { content?: unknown }).content;
  return typeof content === 'string' ? content : undefined;
}

function isExitResult(value: unknown): value is FactoryExitResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  return (
    (result.factoryExit === 'approved' || result.factoryExit === 'refused') &&
    typeof result.reason === 'string' &&
    ['details', 'headSha', 'outcome'].every(field => result[field] === undefined || typeof result[field] === 'string')
  );
}

/**
 * How an exit tool's completed call ended, or undefined for a call that failed. A tool that says
 * so with {@link exitApproved} or {@link exitRefused} is taken at its word; `submit_plan` approves
 * with an approved plan and refuses with one sent back; any other successful result approves.
 */
export function readExitResult(
  toolName: string,
  status: 'success' | 'error',
  value: unknown,
): FactoryExitResult | undefined {
  if (status !== 'success') return undefined;
  if (isExitResult(value)) return value;
  if (value && typeof value === 'object' && (value as { isError?: unknown }).isError === true) return undefined;
  if (toolName === 'submit_plan') {
    const text = resultText(value);
    if (text?.startsWith(PLAN_APPROVED)) return exitApproved({ reason: 'The plan was approved.' });
    if (text?.startsWith(PLAN_REFUSED)) {
      return exitRefused({ reason: text.slice(0, 1_000) });
    }
    return undefined;
  }
  return exitApproved({ reason: `${toolName} succeeded.` });
}
