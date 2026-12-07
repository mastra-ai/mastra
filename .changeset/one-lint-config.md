---
'@mastra/playground-ui': minor
---

`@mastra/playground-ui/oxlint` now exports `recommended` as a whole oxlint config with every design-system rule on, so apps no longer hand-pick rules and drift apart. It loads the plugin itself and turns the rules off in tests (most also in stories). Your config lists only its opt-outs.

Before:

```ts
import { copyRuleExclusions, pageRules, recommended } from '@mastra/playground-ui/oxlint';

export default defineConfig({
  jsPlugins: ['@mastra/playground-ui/oxlint'],
  rules: { ...recommended },
  overrides: [copyRuleExclusions, { files: ['src/pages/**'], rules: pageRules }],
});
```

After:

```ts
import { recommended } from '@mastra/playground-ui/oxlint';

export default defineConfig({
  extends: [recommended],
  overrides: [{ files: ['src/legacy/**'], rules: { 'playground-ui/text-role': 'off' } }],
});
```

`copyRules`, `pageRules`, `spacingRules` and `copyRuleExclusions` are removed. The package also ships its agent guide, `skills/mastra-frontend/SKILL.md`, so an app's agents read the guidance for the version it installs. It now says a loading button uses `loading`, never a `Spinner` as its icon.
