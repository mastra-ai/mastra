---
'@mastra/langsmith': patch
'@mastra/braintrust': patch
'@mastra/sentry': patch
'@mastra/posthog': patch
---

Fixed spans that got a false error when `spanFilter` kept the start of a span and dropped its end. LangSmith, Braintrust, and PostHog recorded these spans with the error "Observability is shutting down." LangSmith, Braintrust, and Sentry now close the span at its end time, with no error. PostHog, which sends a span only when it ends, no longer sends it. See #29693.
