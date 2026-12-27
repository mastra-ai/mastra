import { AsyncLocalStorage } from 'node:async_hooks';

// A callback scheduled by a tool inherits its context even after execute returns.
// Revoke the exemption on settlement, not when the parent run finishes.
type ToolContext = { owner?: object; caller?: ToolContext };
const currentTool = new AsyncLocalStorage<ToolContext>();

export function belongsToRunningTool(owner: object | undefined) {
  // A settled inner tool breaks the chain, even if its caller is still executing.
  for (let tool = currentTool.getStore(); tool?.owner; tool = tool.caller) {
    if (tool.owner === owner) return true;
  }
  return false;
}

export async function inToolExecution<T>(owner: object, execute: () => T) {
  const context: ToolContext = { owner, caller: currentTool.getStore() };
  try {
    return await currentTool.run(context, execute);
  } finally {
    context.owner = undefined;
    context.caller = undefined;
  }
}
