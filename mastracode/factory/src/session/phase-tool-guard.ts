import { CREATE_CHANGE_REQUEST_TOOL } from '@internal/factory-contract';

import type { IntegrationTools } from '../integrations/base.js';
import { SELF_REVIEW_TOOL } from '../rules/self-review-tool.js';

/**
 * Tools the guard leaves alone: the tools that end a phase, which its exit tool governs, and
 * `source_control_create_change_request`, which checks its grant itself with more exceptions.
 */
const UNGUARDED: ReadonlySet<string> = new Set([
  'factory_report_outcome',
  SELF_REVIEW_TOOL,
  CREATE_CHANGE_REQUEST_TOOL,
]);

/**
 * `tools`, with each call refused when `refusal` names a reason for that tool: the call fails with
 * the reason, and the tool's own `execute` never runs.
 */
export function guardPhaseTools(
  tools: IntegrationTools,
  refusal: (tool: string) => Promise<string | undefined>,
): IntegrationTools {
  const guarded: IntegrationTools = {};
  for (const [name, tool] of Object.entries(tools)) {
    const execute = (tool as { execute?: unknown } | undefined)?.execute;
    if (UNGUARDED.has(name) || typeof execute !== 'function') {
      guarded[name] = tool;
      continue;
    }
    // Keep the tool's prototype, so class-based tools keep their methods.
    const copy = Object.assign(Object.create(Object.getPrototypeOf(tool) as object) as object, tool);
    guarded[name] = Object.assign(copy, {
      execute: async (...args: unknown[]) => {
        const reason = await refusal(name);
        if (reason) throw new Error(reason);
        return (execute as (...args: unknown[]) => unknown).apply(tool, args);
      },
    }) as IntegrationTools[string];
  }
  return guarded;
}
