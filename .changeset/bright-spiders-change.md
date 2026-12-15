---
'@mastra/factory': minor
---

Added your own default model and model packs to the Factory MCP server, as `factory_default_model_get`, `factory_default_model_update` and `factory_model_packs_update`. An MCP client can now read and change the model your new Factory sessions start on, the same way the Settings page does. Viewers can read their defaults; changing them needs write access, and only ever changes the caller's own.

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "factory_default_model_update", "arguments": { "body": { "modelId": "openai/gpt-6.2-sol" } } }
}
```
