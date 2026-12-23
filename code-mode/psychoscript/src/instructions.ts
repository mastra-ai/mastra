/** The mirror-mode paragraph the processor adds to the system prompt. */
export function createInstructions(toolId: string): string {
  return (
    `\`${toolId}\` can call every tool you have, as \`await tools.<name>(input)\`, with the same input and output as calling it yourself. ` +
    'Use brackets only for a name that isn\'t a valid JavaScript identifier, such as `tools["linear.get_issue"](input)`. ' +
    'Write tool names exactly as you see them; when you\'re not sure a tool exists, `search("keyword")` lists matches. ' +
    'Direct calls don\'t show you what a tool returns, so call `describe("name")` before depending on a field of its result. ' +
    'When a tool inside the program needs approval or an answer from the user, the program waits and then carries on; ' +
    "don't call it again. `console.log` lines come back next to the result. " +
    'Programs are strict-mode JavaScript: no TypeScript, `import`, `fetch`, timers, `Intl`, `#private` fields, ' +
    'static blocks, `Symbol()`, `Proxy` or `Reflect`, and only classes can be called with `new`.'
  );
}

export const EXECUTE_TOOL_DESCRIPTION =
  'Runs one JavaScript program against your tools and returns what it returns. ' +
  'Inside it, call any of your tools with `await tools.<name>(input)`, or `tools["<name>"](input)` when the name isn\'t a valid identifier. ' +
  'Reach for it when the work takes several tool calls, a loop, parallel calls or computation over the results; ' +
  'a single call is cheaper as a direct tool call. ' +
  'Every run starts from scratch, so variables from an earlier run are gone. ' +
  "A call you don't await may not finish, because the run ends after the last line. " +
  "Wrap calls that can fail in try/catch, and use Promise.allSettled when one failure shouldn't cancel the rest. " +
  'Keep the returned value small: it is added to your context. ' +
  'Plain JavaScript only, without TypeScript, imports or fetch.';
