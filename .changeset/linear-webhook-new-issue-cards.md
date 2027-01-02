---
'@mastra/factory': patch
---

New Linear issues now show up on Factory boards as soon as Linear's webhook arrives, instead of waiting for the next reconcile. This applies to Factories that use Linear through Mastra Connect. Only projects that bound the issue's Linear team or project get a card, and existing cards update as before. The reconcile backstop now runs every five minutes by default instead of hourly; `MASTRACODE_LINEAR_ISSUE_RECONCILE_INTERVAL_MS` still overrides it.
