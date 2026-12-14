---
'@mastra/opencode': minor
---

Rewrote `@mastra/opencode` as an OpenCode 2 plugin. This is a breaking change: OpenCode 1 is no longer supported, so stay on 0.1.x if you use it.

Long OpenCode sessions now keep their context with Observational Memory, using the providers and logins configured in OpenCode. The terminal UI shows memory status in the footer and sidebar and adds a `/memory` command, and the agent gets a `recall` tool to read the messages behind its observations. The thresholds default to a share of the model's context window (15% and 20%, Mastra Code's 30,000 and 40,000 on a 200,000-token model).

**Before:** a `.opencode/plugins/mastra.ts` file re-exporting `MastraPlugin`, and settings in `.opencode/mastra.json`.

**After:**

```json title="opencode.json"
{
  "plugins": [{ "package": "@mastra/opencode", "options": { "observation": { "messageTokens": 0.1 } } }],
  "agents": { "mastra-observer": { "model": "anthropic/claude-haiku-5-5" } }
}
```

Sessions from earlier alpha builds show no counter until their next message.

The old `.opencode/memory/observations.db` isn't migrated, and the `memory_status` and `memory_observations` tools are removed. See the [OpenCode guide](https://mastra.ai/integrations/coding-agents/opencode).
