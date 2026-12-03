---
'@mastra/arize': patch
'@mastra/arthur': patch
'@mastra/braintrust': patch
'@mastra/code-sdk': patch
'@mastra/datadog': patch
'@mastra/deepeval': patch
'@mastra/laminar': patch
'@mastra/langfuse': patch
'@mastra/langsmith': patch
'@mastra/otel-bridge': patch
'@mastra/otel-exporter': patch
'@mastra/posthog': patch
'@mastra/sentry': patch
---

These packages now require `@mastra/core >=1.88.0-0 <2.0.0-0`. They depend on `@mastra/observability`, which now imports a setup utility that `@mastra/core` adds in 1.88.0. Upgrade `@mastra/core` together with them.
