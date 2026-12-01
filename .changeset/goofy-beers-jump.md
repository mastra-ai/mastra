---
'@mastra/core': minor
'@mastra/factory': patch
---

Added `scripts` and `assets` to `createSkill()`, so skills defined in code can bundle the same files as a skill folder. File keys can include subdirectories, and assets can be binary. The agent reads them with `skill_read`, which returns supported images and PDFs as media.

```typescript
import { readFileSync } from 'node:fs';
import { createSkill } from '@mastra/core/skills';

const release = createSkill({
  name: 'release',
  description: 'Use when publishing a release.',
  instructions: 'Run the preflight checks, then publish.',
  references: { 'checks/preflight.md': '# Preflight\n- Changelog updated' },
  scripts: { 'publish.sh': '#!/bin/sh\npnpm publish -r' },
  assets: { 'logo.png': readFileSync('./logo.png') },
});
```

`createSkill()` now checks every key in `references`, `scripts`, and `assets`. A key must be a relative path separated by `/`, with no empty, `.`, or `..` segments and no drive letter such as `C:`. A key also can't be the folder of another key. Rename any reference key that breaks these rules, since `createSkill()` now throws for it.
