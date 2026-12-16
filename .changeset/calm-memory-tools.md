---
'@mastra/factory': minor
---

Added memory settings to the Factory MCP server: `factory_memory_settings_get`, `factory_memory_model_update`, `factory_memory_thresholds_update` and `factory_memory_attachments_update`. They answer the same as the `/web/config/om` routes. Leave out `factoryId` to read or change your own settings; pass the project id from `factory_project_get` for the Factory's shared settings, which only organization admins can change.

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "factory_memory_thresholds_update", "arguments": { "body": { "observationThreshold": 30000 } } }
}
```
