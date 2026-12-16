---
'@mastra/factory': minor
---

Added intake settings to the Factory MCP server, so an MCP client can set up where work comes from:

- `factory_intake_source_list` lists the sources each connected service offers, such as Linear teams or GitHub repositories.
- `factory_intake_config_get` and `factory_intake_config_update` read and choose which sources each service syncs.
- `factory_intake_binding_list`, `factory_intake_binding_set` and `factory_intake_binding_delete` read and change which Factory project each source feeds.
- `factory_intake_item_list` lists the issues in the synced sources, a page at a time.

Anyone in the organization can use the read tools. The tools that change intake are offered only to organization admins, as in the UI. They answer the same as the `/web/intake` routes, which are unchanged. A binding takes the Factory's project id as `factoryProjectId`, which an agent reads from `factory_project_get`.

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "factory_intake_binding_set",
    "arguments": {
      "body": { "integrationId": "linear", "sourceId": "<team-id>", "factoryProjectId": "<project-id>" }
    }
  }
}
```
