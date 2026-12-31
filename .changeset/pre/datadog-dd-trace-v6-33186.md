---
'@mastra/datadog': minor
---

Added support for dd-trace v6. `@mastra/datadog` now accepts `dd-trace` `^5.140.0 || ^6.29.0`, so an app that installs dd-trace v6 can share one copy with `@mastra/datadog` instead of always ending up with a second v5 copy. If your lockfile already holds two copies, run `npm dedupe` (or your package manager's equivalent). Apps that stay on dd-trace v5 are not affected. New installs without their own `dd-trace` dependency now get v6. Fixes [#33186](https://github.com/mastra-ai/mastra/issues/33186).

Fixed `DatadogBridge` trace nesting. LLM Observability spans that dd-trace creates inside a Mastra span, such as an auto-instrumented model call in a tool or your own `tracer.llmobs.trace()` call, now appear under that Mastra span instead of as separate root spans. Services that receive the trace headers also nest their LLM spans under the Mastra span that called them.
