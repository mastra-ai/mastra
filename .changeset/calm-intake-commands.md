---
'mastra': minor
---

Added Factory intake settings commands to `mastra api`: `factory intake sources`, `factory intake items`, `factory intake-config get|set` and `factory intake-binding list|set|delete`. They send the selected organization, as the other Factory commands do.

`intake-config set` replaces the source list of each service you name, and leaves the services you don't name alone. Run `intake-config get` first and include every source you want to keep:

```bash
mastra api factory intake sources '{"integrationId":"linear"}'
mastra api factory intake-config get
mastra api factory intake-config set '{"linear":{"enabled":true,"sourceIds":["<team-id>"]}}'
mastra api factory intake-binding set '{"integrationId":"linear","sourceId":"<team-id>","factoryProjectId":"<project-id>"}'
```
