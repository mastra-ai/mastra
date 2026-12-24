---
'mastra': patch
'create-mastra': patch
'create-factory': patch
---

Added `mastra telemetry disable`, `mastra telemetry enable`, and `mastra telemetry status`. The choice is saved in `~/.mastra/telemetry.json` and applies to the CLI, Mastra servers, Studio, Mastra Code, and Factory run by your user on that machine. `DO_NOT_TRACK` and `MASTRA_TELEMETRY_DISABLED` override it. A deployed server needs one of those environment variables.

```bash
mastra telemetry disable
```

`create-mastra` and `create-factory` run before the CLI is installed, so opt out of their telemetry with `DO_NOT_TRACK=1` or `MASTRA_TELEMETRY_DISABLED=1`.

CLI events now use the shared install ID in `~/.mastra/analytics.json` instead of a separate one, and no longer send `machine_id` (your hostname). Event names are unchanged. `cli_command` no longer sends local paths or error messages: options that take a path (`dir`, `root`, `env`, `envFile`) are sent as `true` or `false`, and a failed command sends only the error code or class, such as `ENOENT`. `mastra studio` now hides Studio analytics whenever telemetry is off, including when you used `mastra telemetry disable`.

See [Telemetry: what Mastra tracks and why](https://mastra.ai/docs/telemetry) for what's sent.
