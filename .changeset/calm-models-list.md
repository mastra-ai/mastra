---
'@mastra/factory': minor
---

Added model discovery to the Factory MCP server. `factory_model_list` lists the models you can run, by the id a default model or model pack takes, and `factory_provider_list` lists model providers and which credential each runs on for you. Name a Factory project with `factoryId` to list what its sessions can run. Both are read-only and answer the same as `GET /web/config/models` and `GET /web/config/providers`, so an MCP client can now pick a valid model before calling `factory_default_model_update` or `factory_model_packs_update`.

Call it from an MCP client connected to `https://<your-factory>/api/mcp`:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "factory_model_list",
    "arguments": { "query": { "factoryId": "<project-id>" } }
  }
}
```
