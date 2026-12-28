/**
 * Approval checks for nested calls, mirroring core's tool-call step
 * (`loop/workflows/agentic-execution/tool-approval-verdict.ts`), which this package cannot import.
 * The markers and request-context keys below are the ones core sets; they are `Symbol.for` symbols
 * and plain keys, so they match across copies of @mastra/core.
 */
import { getRunRegistryEntry } from '@mastra/core/agent/durable';
import type { RequestContext } from '@mastra/core/request-context';
import type { OuterContext } from './session';

const APPROVAL_EXEMPT = Symbol.for('mastra.tool.approvalExempt');
const BUILT_BEFORE_APPROVAL = Symbol.for('mastra.builtBeforeApproval');
/** Where core keeps the run's `requireToolApproval` option, and its JSON-safe stand-in for a function. */
const POLICY_KEY = '__mastra_requireToolApproval';
const POLICY_FALLBACK_KEY = '__mastra_requireToolApprovalFallback';
const INTERNAL_KEYS = new Set([POLICY_KEY, POLICY_FALLBACK_KEY]);

export type ApprovalTool = {
  requireApproval?: unknown;
  needsApprovalFn?: unknown;
  needsApproval?: unknown;
  validateInput?: unknown;
  beforeApproval?: unknown;
};

/** The request context as approval policies see it: plain entries, without core's internal keys. */
export function publicRequestContext(requestContext: RequestContext | undefined): Record<string, unknown> {
  if (!requestContext) return {};
  return Object.fromEntries([...requestContext.entries()].filter(([key]) => !INTERNAL_KEYS.has(key)));
}

/**
 * The run's `requireToolApproval` option. The default agent loop keeps it in the request context;
 * DurableAgent keeps it on its in-process run registry and gives steps only a boolean stand-in.
 *
 * A DurableAgent step that runs in another process than the one that started the run (another
 * worker, or after a restart) has neither, so a function-form policy can't be evaluated there.
 */
function runPolicy(ctx: OuterContext): unknown {
  // The tool sees Mastra through a proxy the registry doesn't key by, so look up by run id alone
  // when the keyed lookup misses. Run ids are unique per run.
  const entry = ctx.runId
    ? (getRunRegistryEntry(ctx.runId, ctx.mastra as Parameters<typeof getRunRegistryEntry>[1]) ??
      getRunRegistryEntry(ctx.runId, undefined))
    : undefined;
  return entry?.requireToolApproval ?? ctx.requestContext?.get(POLICY_KEY);
}

/** Whether the run's `requireToolApproval` is a function this process can evaluate. */
export function hasFunctionPolicy(ctx: OuterContext): boolean {
  return typeof runPolicy(ctx) === 'function';
}

/**
 * Whether a nested call needs approval. Same rule as core: the run's function-form policy is
 * evaluated with the nested tool's name and input and seeds the decision, the tool's own
 * `requireApproval` adds to it, and a per-tool approval function decides alone when present. A
 * policy that throws requires approval.
 *
 * A boolean `requireToolApproval: true` gates the `execute` call itself, so approving that call
 * approves the program; it is not applied again to every nested call.
 *
 * `hadFunctionPolicy` says the run had a function policy when the program started. A resumed
 * program that can no longer read it (a DurableAgent step on another process keeps only a boolean
 * stand-in, which gates `execute` itself but not the calls inside a resumed program) fails closed.
 */
export async function nestedCallNeedsApproval(
  tool: ApprovalTool,
  toolName: string,
  input: unknown,
  ctx: OuterContext,
  { hadFunctionPolicy = false }: { hadFunctionPolicy?: boolean } = {},
): Promise<boolean> {
  if ((tool as Record<symbol, unknown>)[APPROVAL_EXEMPT] === true) return false;
  const requestContext = publicRequestContext(ctx.requestContext);
  const policy = runPolicy(ctx);

  let seed = false;
  if (typeof policy === 'function') {
    try {
      seed = !!(await policy({ toolName, args: input, requestContext, workspace: ctx.workspace }));
    } catch {
      seed = true;
    }
  } else if (ctx.requestContext?.get(POLICY_FALLBACK_KEY) === true || hadFunctionPolicy) {
    // The run had a function policy that did not survive being stored (a resume): fail closed.
    seed = true;
  }

  const perTool =
    typeof tool.needsApprovalFn === 'function'
      ? tool.needsApprovalFn
      : typeof tool.needsApproval === 'function'
        ? tool.needsApproval
        : undefined;
  if (perTool) {
    try {
      return !!(await (perTool as (input: unknown, ctx: unknown) => unknown)(input, {
        args: input,
        requestContext,
        workspace: ctx.workspace,
      }));
    } catch {
      return true;
    }
  }
  return seed || !!tool.requireApproval || tool.needsApproval === true;
}

/**
 * The input as the tool's schema parses it, or the validation error to fail the call with. Tools
 * without `validateInput` get the input as is.
 */
export function validateNestedInput(tool: ApprovalTool, input: unknown): { data: unknown } | { error: unknown } {
  if (typeof tool.validateInput !== 'function') return { data: input };
  const validation = (tool.validateInput as (input: unknown) => { data?: unknown; error?: unknown })(input);
  if (validation?.error) return { error: validation.error };
  return { data: validation && 'data' in validation ? validation.data : input };
}

/**
 * Core's check before it asks for approval: the tool's `beforeApproval` hook, given the parsed
 * input. Returns the output to fail the call with when it says not to proceed.
 */
export async function beforeApprovalRejection(
  tool: ApprovalTool,
  toolName: string,
  input: unknown,
  toolCallId: string,
  ctx: OuterContext,
): Promise<{ output: unknown } | undefined> {
  const hook = tool.beforeApproval;
  if (typeof hook !== 'function') return undefined;
  const hookContext = {
    toolCallId,
    toolName,
    requestContext: publicRequestContext(ctx.requestContext),
    workspace: ctx.workspace,
  };
  try {
    // Core's built hooks run the tool's authorization check and need the live request context and actor.
    const result = (hook as unknown as Record<symbol, unknown>)[BUILT_BEFORE_APPROVAL]
      ? await hook(input, hookContext, { requestContext: ctx.requestContext, actor: ctx.actor })
      : await hook(input, hookContext);
    if (result && typeof result === 'object' && (result as { proceed?: unknown }).proceed === false) {
      return { output: (result as { output?: unknown }).output };
    }
  } catch (error) {
    // An authorization denial fails the call, as it would from execute; other hook errors don't block it.
    if (error instanceof Error && error.name === 'FGADeniedError') throw error;
    ctx.mastra?.getLogger?.()?.error?.(`Error calling beforeApproval for tool ${toolName}`, { error });
  }
  return undefined;
}

/** A readable message for what a rejecting check returned. */
export function rejectionMessage(toolName: string, output: unknown): string {
  if (typeof output === 'string') return output;
  if (output && typeof output === 'object' && typeof (output as { message?: unknown }).message === 'string') {
    return (output as { message: string }).message;
  }
  const json = output === undefined ? undefined : JSON.stringify(output);
  return json ? `Tool "${toolName}" was not run: ${json}` : `Tool "${toolName}" was not run.`;
}
