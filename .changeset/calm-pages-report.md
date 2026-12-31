---
'@mastra/connect': minor
---

Added two read-only incident.io tools, so an agent can check what customers have been told during an incident.

- `incident_io_list_status_pages` lists your status pages with their public URLs.
- `incident_io_list_status_page_incidents` lists the incidents published on a page, with every update customers saw. Use `start_at` and `end_at` to limit the time range.

```ts
import { tools } from '@mastra/connect';

tools({
  providers: {
    'incident-io': {
      allowTools: ['incident_io_list_status_pages', 'incident_io_list_status_page_incidents'],
    },
  },
});
```
