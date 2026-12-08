---
'@mastra/playground-ui': minor
---

`@mastra/playground-ui/oxlint` now exports `recommended` as a whole oxlint config with every design-system rule on, so apps no longer hand-pick rules and drift apart. It loads the plugin itself and turns the rules off in tests. In stories, the typography, copy, page width and icon size rules are off. Your config lists only its opt-outs.

Before:

```ts
import { copyRuleExclusions, pageRules, recommended } from '@mastra/playground-ui/oxlint';
import { defineConfig } from 'oxlint';

export default defineConfig({
  jsPlugins: ['@mastra/playground-ui/oxlint'],
  rules: { ...recommended },
  overrides: [copyRuleExclusions, { files: ['src/pages/**'], rules: pageRules }],
});
```

After:

```ts
import { recommended } from '@mastra/playground-ui/oxlint';
import { defineConfig } from 'oxlint';

export default defineConfig({
  extends: [recommended],
  overrides: [{ files: ['src/legacy/**'], rules: { 'playground-ui/text-role': 'off' } }],
});
```

`copyRules`, `pageRules`, `spacingRules` and `copyRuleExclusions` are removed.
