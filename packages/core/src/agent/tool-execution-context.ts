import { AsyncLocalStorage } from 'node:async_hooks';

// A callback scheduled by a tool inherits its context even after execute returns.
// Revoke the exemption on settlement, not when the parent run finishes.
const currentTool = new AsyncLocalStorage<{ owner?: object }>();

export function belongsToRunningTool(owner: object | undefined) {
  return !!owner && currentTool.getStore()?.owner === owner;
}

export async function inToolExecution<T>(owner: object, execute: () => T) {
  const context: { owner?: object } = { owner };
  try {
    return await currentTool.run(context, execute);
  } finally {
    context.owner = undefined;
  }
}
