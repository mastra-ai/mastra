import type { IntegrationTools } from '../integrations/base.js';
import { SELF_REVIEW_TOOL } from '../rules/self-review-tool.js';

/** Tools the guard leaves alone: the tools that end a phase, which its exit tool governs. */
const UNGUARDED: ReadonlySet<string> = new Set(['factory_report_outcome', SELF_REVIEW_TOOL]);

/**
 * `tools`, with each call refused when `refusal` names a reason for that tool: the call fails with
 * the reason, and the tool's own `execute` never runs. A tool `checksItself` names checks its grant
 * itself, as Factory's `source_control_create_change_request` does with more exceptions; a tool
 * another source gives under that name is still guarded.
 */
export function guardPhaseTools(
  tools: IntegrationTools,
  refusal: (tool: string) => Promise<string | undefined>,
  checksItself: (tool: string) => boolean = () => false,
): IntegrationTools {
  const guarded: IntegrationTools = {};
  for (const [name, tool] of Object.entries(tools)) {
    const execute = (tool as { execute?: unknown } | undefined)?.execute;
    if (UNGUARDED.has(name) || checksItself(name) || typeof execute !== 'function') {
      guarded[name] = tool;
      continue;
    }
    const guardedExecute = async (...args: unknown[]) => {
      const reason = await refusal(name);
      if (reason) throw new Error(reason);
      return (execute as (...args: unknown[]) => unknown).apply(tool, args);
    };
    // A proxy, not a copy: every other property, getters and methods included, still reads from the tool
    // itself, so a getter or method backed by a private field keeps working.
    const copy = new Proxy(tool as object, {
      get: (target, property) => {
        if (property === 'execute') return guardedExecute;
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
      getOwnPropertyDescriptor: (target, property) => {
        const descriptor = Reflect.getOwnPropertyDescriptor(target, property);
        return property === 'execute' && descriptor?.configurable
          ? { ...descriptor, get: undefined, set: undefined, value: guardedExecute, writable: true }
          : descriptor;
      },
    });
    guarded[name] = copy as IntegrationTools[string];
  }
  return guarded;
}
