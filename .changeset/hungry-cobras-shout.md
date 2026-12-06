---
'@mastra/code-sdk': minor
---

Added experimental Code Mode for the coding agent, off by default. The agent gets an `execute` tool that runs a JavaScript program calling its other tools. Turn it on with `"experimentalCodeMode": true` in the Mastra Code settings file, or pass it to `createMastraCode()`, which overrides the setting.

```ts
const code = await createMastraCode({ experimentalCodeMode: true });
```

The `execute` call itself does not ask for approval. Each tool call inside the program follows your approval rules and PreToolUse hooks under its own name, so a shell command run from a program still asks for approval. A per-tool rule for `execute` still applies.
