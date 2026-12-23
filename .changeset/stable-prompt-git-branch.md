---
'@mastra/code-sdk': patch
'@mastra/core': patch
---

Fixed the coding agent's system prompt changing when the git branch changes or a sandbox finishes cloning mid-session. The change missed the prompt cache and could make Anthropic reject the request with "Invalid signature in thinking block". The prompt no longer names the current branch; the agent can run `git` to find it.

`buildBasePrompt()` now leaves the git line out when `gitBranch` is omitted. Pass an empty string to keep `Not a git repository`.
