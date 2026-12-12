# @mastra/opencode

An [OpenCode](https://opencode.ai/docs) 2 plugin that runs Mastra [Observational Memory](https://mastra.ai/docs/memory/observational-memory) in your sessions, so long coding sessions keep their context. It uses the providers and logins you already set up in OpenCode.

## Installation

OpenCode installs the package from npm itself once it's in `plugins` (see Usage). Run this only to read the package or its types locally:

```bash
npm install @mastra/opencode
```

## Usage

Add the plugin to `plugins` in your `opencode.json`. OpenCode loads it the next time it starts:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@mastra/opencode"]
}
```

A bare package name stays on the version OpenCode first installed. Use `@mastra/opencode@latest` to follow new releases, or `@mastra/opencode@<version>` to pin one.

A `memory` line in the footer under the prompt shows the session's memory status. Run `/memory` for status and settings.

Before removing the plugin, run `/memory detach` in the sessions you keep, or `/memory detach all`. OpenCode then continues them on its own.

Versions 0.1.x are for OpenCode 1. This version doesn't read `.opencode/plugins/mastra.ts` or `.opencode/mastra.json`, and doesn't migrate `.opencode/memory/observations.db`.

## Documentation

- [OpenCode guide](https://mastra.ai/integrations/coding-agents/opencode): Observer and Reflector models, plugin options, the `recall` tool, compaction, stored data, troubleshooting and migration from 0.1.x.

## Changelog

See the [package changelog](https://github.com/mastra-ai/mastra/blob/main/integrations/opencode/CHANGELOG.md) for version history and release notes.

## Support

We have an [open community Discord](https://discord.gg/mastra-ai). Come and say hello and let us know if you have any questions or need any help getting things running.
