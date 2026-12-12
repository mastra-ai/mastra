# @mastra/opencode

An [OpenCode](https://opencode.ai/docs) 2 plugin that runs Mastra [Observational Memory](https://mastra.ai/docs/memory/observational-memory) in your sessions, so long coding sessions keep their context. It uses the providers and logins you already set up in OpenCode.

## Installation

Add the package to `plugins` in your `opencode.json`. OpenCode installs it the next time it starts:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@mastra/opencode"]
}
```

A `memory` line in the footer under the prompt shows the session's memory status. Run `/memory` for status and settings.

## Documentation

The [OpenCode integration guide](https://mastra.ai/integrations/other/opencode) covers the Observer and Reflector models, plugin options, the `recall` tool, compaction, stored data, troubleshooting and migration from 0.1.x.

## OpenCode 1

Versions 0.1.x are for OpenCode 1. This version doesn't read `.opencode/plugins/mastra.ts` or `.opencode/mastra.json`, and doesn't migrate `.opencode/memory/observations.db`.

## Support

We have an [open community Discord](https://discord.gg/mastra-ai). Come and say hello and let us know if you have any questions or need any help getting things running.
