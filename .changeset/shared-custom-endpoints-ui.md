---
'@mastra/playground-ui': patch
'@mastra/client-js': patch
---

Factory's custom OpenAI-compatible endpoint form, dialog and row moved into `@mastra/playground-ui/domains/factory`, with `ProviderListWithCustomEndpoints` pairing them with the provider list, so any Factory host can add, test and edit custom endpoints.
