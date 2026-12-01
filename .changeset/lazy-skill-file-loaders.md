---
'@mastra/core': minor
---

Added on-demand loading for files bundled with `createSkill()`. Any value in `references`, `scripts`, or `assets` can now be a function that returns the content. Mastra calls it only when the agent reads that file with `skill_read`, so large or binary files no longer stay in memory for as long as the skill exists. Listing a skill's files and searching skills never call a loader, and loader-backed references aren't included in skill search. If a loader fails, the agent is told the file wasn't found and the run continues.

```typescript
import { readFile } from 'node:fs/promises';
import { createSkill } from '@mastra/core/skills';

const brand = createSkill({
  name: 'brand',
  description: 'Use when producing on-brand material.',
  instructions: 'Follow the brand guide in assets/guide.pdf.',
  assets: {
    'logo.png': () => readFile('./brand/logo.png'),
    'guide.pdf': async () => new Uint8Array(await (await fetch('https://example.com/brand-guide.pdf')).arrayBuffer()),
  },
});
```
