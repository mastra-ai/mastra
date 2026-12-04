/** The mirror-mode paragraph the processor adds to the system prompt. */
export function createInstructions(toolId: string): string {
  return (
    `The \`${toolId}\` tool runs a JavaScript program. Every other tool you have is also callable inside it as ` +
    '`await tools["<name>"](input)` (or `tools.<name>(input)`), with the same input and output as calling it directly. ' +
    'Prefer it when a task needs several tool calls, loops, batching with Promise.all, or computing over results, ' +
    "and `return` the final value. In the program, `describe(name)` returns a tool's input and output types, " +
    '`search(query)` finds tools by keyword, and `console.log` output is returned with the result. ' +
    'The language is plain strict-mode JavaScript: no TypeScript, timers, Intl, private class fields (#x), ' +
    'static blocks, Symbol(), Proxy or Reflect, and `new` only works on classes.'
  );
}

export const EXECUTE_TOOL_DESCRIPTION =
  'Run a JavaScript program that calls your tools as `await tools["<name>"](input)` and returns a value. ' +
  'Use it for multi-step work: several tool calls, loops, Promise.all batching, and computing over results. ' +
  'End with `return <value>`. Plain JavaScript only: no TypeScript, no timers, no Intl, no private class fields.';
