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
    // A proxy over an empty object that reads everything but `execute` from the tool itself, with the tool
    // as the receiver: getters and methods backed by private fields keep working, and since the empty target
    // holds no properties, no frozen or accessor property of the tool's constrains what the proxy reports.
    const original = tool as object;
    const copy = new Proxy(Object.create(null) as object, {
      get: (_, property) => {
        if (property === 'execute') return guardedExecute;
        const value = Reflect.get(original, property, original) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(original) : value;
      },
      set: (_, property, value) => property !== 'execute' && Reflect.set(original, property, value, original),
      has: (_, property) => property === 'execute' || Reflect.has(original, property),
      ownKeys: () => [...new Set([...Reflect.ownKeys(original), 'execute'])],
      getOwnPropertyDescriptor: (_, property) => {
        if (property === 'execute') {
          return { value: guardedExecute, writable: true, enumerable: true, configurable: true };
        }
        const descriptor = Reflect.getOwnPropertyDescriptor(original, property);
        if (!descriptor) return undefined;
        return {
          value: Reflect.get(original, property, original),
          writable: descriptor.writable ?? descriptor.set !== undefined,
          enumerable: descriptor.enumerable,
          configurable: true,
        };
      },
      getPrototypeOf: () => Reflect.getPrototypeOf(original),
    });
    guarded[name] = copy as IntegrationTools[string];
  }
  return guarded;
}
