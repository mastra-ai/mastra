---
'@mastra/client-js': patch
---

Factory board types now accept any tool id in a phase's `tools`, where before they only accepted `source_control_create_change_request`.

```ts
import type { StoredBoardResponse } from '@mastra/client-js';

const phase: StoredBoardResponse['board']['phases'][number] = {
  key: 'qa',
  name: 'QA',
  kind: 'working',
  tools: ['source_control_review_change_request', 'deploy_preview'],
};
```
