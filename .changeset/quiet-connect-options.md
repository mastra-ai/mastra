---
'@mastra/connect': minor
---

Expose fixed payload field values from the Connect event catalog. Open-ended fields return `undefined`.

```ts
import { eventFieldOptions } from '@mastra/connect';

const states = eventFieldOptions('github', 'pull_request.state'); // ['closed', 'open']
```
