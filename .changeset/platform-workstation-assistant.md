---
'@mastra/platform': minor
---

Added a built-in Workstation assistant: `project.getAssistant({ confirm })` returns a `WorkstationAssistant`, a local agent that answers questions about the project in plain language. It runs on Gateway inference (`gatewayUrl`/`gatewayApiKey`, falling back to `MASTRA_GATEWAY_URL` and `MASTRA_GATEWAY_API_KEY`; a missing key throws `PlatformAssistantSetupError`) and carries typed tools over the project handle: listing agents, reading agent configuration, traces, infrastructure resources, memory threads and messages, knowledge search, and datasets. Reads are paginated and bounded, secrets and URL tokens are redacted before anything reaches the model, and every change (such as `update_agent_config`) calls your `confirm` callback first — declining reports back to the model without writing anything.

```ts
const assistant = project.getAssistant({
  confirm: async action => await askTheUser(action.description),
});
const run = await assistant.agent.stream('Which agents does this project have?');
```
