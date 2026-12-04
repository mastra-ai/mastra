---
'@mastra/playground-ui': minor
---

Added a spacing scale and the `playground-ui/spacing-scale` lint rule. Padding, margin and gap now step along twelve rungs on a 4px grid (0, 1, 2, 4, 6, 8, 12, 16, 24, 32, 48, 64px). The rule flags in-between values such as `gap-5` or `p-[13px]` and names the rungs on either side. Foundations / Shape lists every rung with its role.

Turn it on for the files you want to hold to the scale:

```ts
import { spacingRules } from '@mastra/playground-ui/oxlint';

export default defineConfig({
  jsPlugins: ['@mastra/playground-ui/oxlint'],
  overrides: [{ files: ['src/components/**'], rules: spacingRules }],
});
```

**Card spacing**

- `CardHeader` now has 12px above the title, the same as the card's sides and the space before `CardContent`. It used to have 4px. A header styled as a bar with a bottom border keeps its old height with `py-1`.
- `CardFooter` now puts 8px between its buttons.
