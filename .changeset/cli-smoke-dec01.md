---
'mastra': patch
---

Platform CLI fixes from a live run against Mastra Platform:

- `mastra projects delete`, `mastra memory delete`, and `mastra knowledge delete` now ask before deleting, since none of them can be undone. Pass `--yes` to skip the prompt, which scripts and CI need.
- A failed `mastra agents run` or `mastra agents chat` prints the reason once, instead of also dumping the agent's log of the failure.
- `mastra browsers live-view` tells you to pass `--interactive` when the browser provider has no read-only live view, instead of failing with a provider error.
