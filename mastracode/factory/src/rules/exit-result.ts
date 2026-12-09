/**
 * How a phase's exit tool call ended. An exit tool approves, refuses, or names the outcome itself;
 * a call that throws (or returns an error) is none of them and reports nothing, so the agent may
 * call it again.
 */

/** The result an exit tool returns to say how its call ended. */
export type FactoryExitResult =
  | (ExitFindings & { factoryExit: 'approved' | 'refused' })
  | (ExitFindings & { factoryExit: 'outcome'; outcome: string });

interface ExitFindings {
  reason: string;
  /** Markdown the next phase's session needs, such as review findings. */
  details?: string;
  /** The full SHA of the commit the call was made at. */
  headSha?: string;
}

/** An exit tool's result: the call approved. The phase reports its `exitTool.approved` outcome. */
export function exitApproved(result: ExitFindings): FactoryExitResult {
  return { factoryExit: 'approved', ...result };
}

/**
 * An exit tool's result: the call refused. The phase reports its `exitTool.refused` outcome; with
 * none, the card stays and the agent goes on.
 */
export function exitRefused(result: ExitFindings): FactoryExitResult {
  return { factoryExit: 'refused', ...result };
}

/**
 * An exit tool's result naming the outcome it reports, as factory_report_outcome would: one of the
 * phase's outcomes. An outcome into the phase itself moves nothing.
 */
export function exitOutcome(result: ExitFindings & { outcome: string }): FactoryExitResult {
  return { factoryExit: 'outcome', ...result };
}

const PLAN_APPROVED = 'Plan approved.';
const PLAN_REFUSED = 'Plan was not approved';

function resultText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const content = (value as { content?: unknown }).content;
  return typeof content === 'string' ? content : undefined;
}

/** A result that says the call failed: flagged `isError`, or carrying an `error`. */
function failed(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { isError, error } = value as { isError?: unknown; error?: unknown };
  return isError === true || (error !== undefined && error !== null && error !== false && error !== '');
}

function isExitResult(value: unknown): value is FactoryExitResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  const answered =
    result.factoryExit === 'approved' ||
    result.factoryExit === 'refused' ||
    (result.factoryExit === 'outcome' && typeof result.outcome === 'string');
  return (
    answered &&
    typeof result.reason === 'string' &&
    ['details', 'headSha'].every(field => result[field] === undefined || typeof result[field] === 'string')
  );
}

/**
 * How an exit tool's completed call ended, or undefined for a call that failed. A tool that says
 * so with {@link exitApproved}, {@link exitRefused} or {@link exitOutcome} is taken at its word; `submit_plan` approves
 * with an approved plan and refuses with one sent back; any other successful result approves,
 * unless it says it failed (`isError`, or an `error`).
 */
export function readExitResult(
  toolName: string,
  status: 'success' | 'error',
  value: unknown,
): FactoryExitResult | undefined {
  if (status !== 'success') return undefined;
  if (isExitResult(value)) return value;
  if (failed(value)) return undefined;
  if (toolName === 'submit_plan') {
    const text = resultText(value);
    // The plan's answer, as core's submit_plan states it; its text for results stored before it did.
    const action = (value as { submittedPlan?: { action?: unknown } } | undefined)?.submittedPlan?.action;
    if (action === 'approved' || (action === undefined && text?.startsWith(PLAN_APPROVED))) {
      return exitApproved({ reason: 'The plan was approved.' });
    }
    if (action === 'rejected' || (action === undefined && text?.startsWith(PLAN_REFUSED))) {
      return exitRefused({ reason: (text ?? 'The plan was not approved.').slice(0, 1_000) });
    }
    return undefined;
  }
  return exitApproved({ reason: `${toolName} succeeded.` });
}
