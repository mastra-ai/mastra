---
'@mastra/core': minor
---

Added the `skillDescriptionOverflow` workspace option, which loads skills whose `description` is longer than 1,024 characters. Before, such a skill was skipped with a validation error, and that is still the default (`'error'`).

```ts
const workspace = new Workspace({
  filesystem: new LocalFilesystem({ basePath: './workspace' }),
  skills: ['skills'],
  // 'warn': keep the full description and log a warning
  // 'truncate': cut the description to 1,024 characters and log a warning
  skillDescriptionOverflow: 'truncate',
});
```
