---
'@mastra/connect': minor
---

Added 20 incident.io tools that help agents investigate alerts and support people during an incident.

- **Alert notes:** list, get, create, update, and delete notes on an alert or alert group.
- **Links:** list, add, and remove links on alerts and incidents, such as pull requests, tickets, and log searches.
- **Incident context:** read related incidents, the activity log, call transcripts, and maintenance windows.
- **Escalations:** see who was paged, who acknowledged, and who an escalation path would page now. These tools are read-only.

```ts
import { tools } from '@mastra/connect';

tools({
  providers: {
    'incident-io': {
      allowTools: ['incident_io_get_alert', 'incident_io_create_alert_note', 'incident_io_list_escalations'],
    },
  },
});
```
