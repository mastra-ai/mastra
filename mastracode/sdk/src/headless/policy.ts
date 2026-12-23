/**
 * Resolution policies decide how `runMC` resumes interactive events
 * (`tool_approval_required`, `tool_suspended`) without a human in the loop.
 *
 * Policies are pure decision objects: they inspect the event and return a
 * decision. The runner is responsible for applying the decision to the session
 * and for any side effects (emitting labels, etc.). This keeps policies testable
 * and lets CI swap in stricter behavior without touching the runner.
 */
import type { AgentControllerEvent } from '@mastra/core/agent-controller';

import type { PermissionMode, ResolutionPolicy, SuspensionOutcome } from './types.js';

/**
 * Default policy — reproduces the historical headless behavior:
 *  - approve every tool approval request,
 *  - auto-approve `request_access` / sandbox access suspensions ("Yes"),
 *  - auto-approve `submit_plan` suspensions (`{ action: 'approved' }`),
 *  - answer `ask_user` with a "use your best judgment" instruction,
 *  - abort on any other suspension: its tool expects resume data matching its own schema, which
 *    a fixed answer would not satisfy (the tool would reject it or suspend again).
 */
export const autoApprovePolicy: ResolutionPolicy = {
  onToolApproval(_event: Extract<AgentControllerEvent, { type: 'tool_approval_required' }>): 'approve' | 'deny' {
    return 'approve';
  },

  onSuspension(event: Extract<AgentControllerEvent, { type: 'tool_suspended' }>): SuspensionOutcome {
    const payload = (event.suspendPayload ?? {}) as Record<string, unknown>;

    if (event.toolName === 'request_access' || payload.kind === 'sandbox_access_request') {
      return { resumeData: 'Yes' };
    }

    if (event.toolName === 'submit_plan') {
      return { resumeData: { action: 'approved' } };
    }

    if (event.toolName === 'ask_user') {
      return { resumeData: 'Proceed with your best judgment. Do not ask further questions.' };
    }

    return { abort: true, reason: unanswerableSuspensionReason(event.toolName, payload) };
  },
};

/**
 * Names the tool that waits for input. A Code Mode call (`code-mode-suspended` payload) waits on
 * one of the tools its program called, so that nested tool is named too.
 */
export function unanswerableSuspensionReason(toolName: string, payload: Record<string, unknown>): string {
  const call =
    payload.type === 'code-mode-suspended' ? (payload.call as Record<string, unknown> | undefined) : undefined;
  const nested = typeof call?.tool === 'string' ? call.tool : undefined;
  const waiting = nested ? `${nested} (called from ${toolName})` : toolName;
  return `${waiting} is waiting for input that headless mode cannot provide. Run it interactively to answer it.`;
}

/**
 * Strict policy — refuses every tool approval and aborts on any suspension.
 * Useful for CI gating where unattended tool execution must not happen.
 */
export const denyPolicy: ResolutionPolicy = {
  onToolApproval(_event: Extract<AgentControllerEvent, { type: 'tool_approval_required' }>): 'approve' | 'deny' {
    return 'deny';
  },

  onSuspension(_event: Extract<AgentControllerEvent, { type: 'tool_suspended' }>): SuspensionOutcome {
    return { abort: true };
  },
};

/** Resolve a named {@link PermissionMode} to its built-in {@link ResolutionPolicy}. */
export function permissionModeToPolicy(mode: PermissionMode): ResolutionPolicy {
  switch (mode) {
    case 'deny':
      return denyPolicy;
    case 'auto':
    default:
      return autoApprovePolicy;
  }
}
