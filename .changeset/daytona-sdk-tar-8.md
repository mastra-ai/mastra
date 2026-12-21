---
'@mastra/daytona': patch
---

Updated `@daytona/sdk` to `^0.234.3` (from `^0.226.1`). This release accepts `tar` 8, which fixes several `tar` 7 security advisories. The SDK still allows `tar` 7, so you only get these fixes if your own lockfile resolves the `@daytona/sdk` dependency on `tar` to a patched 8.x version (for example, with pnpm, add `"@daytona/sdk>tar": "^8.1.1"` under `overrides` in `pnpm-workspace.yaml`).

This raises the minimum Node.js version for `@mastra/daytona` to `>=22.15.0`, matching the OpenTelemetry dependencies pulled by `@daytona/sdk` 0.234.3.
