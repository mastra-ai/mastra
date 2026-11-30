---
'@mastra/playground-ui': major
---

**Breaking:** Removed the `@mastra/playground-ui/domains/skills/new-skill-editor` and `@mastra/playground-ui/domains/skills/use-new-skill-draft` subpaths. `SkillEditor` now edits saved skills and creates new ones, and creating a skill can start from an uploaded SKILL.md file or skill folder.

Pass `onCreate` and `useSkillEdits(NEW_SKILL)` to create a skill. The name becomes editable, the save bar says Create, and a Write or Upload switch lets people fill the fields from a SKILL.md.

Before:

```tsx
import { NewSkillEditor } from '@mastra/playground-ui/domains/skills/new-skill-editor';
import { useNewSkillDraft } from '@mastra/playground-ui/domains/skills/use-new-skill-draft';

const state = useNewSkillDraft();
<NewSkillEditor state={state} status={status} creating={pending} onCreate={create} />;
```

After:

```tsx
import { SkillEditor } from '@mastra/playground-ui/domains/skills/skill-editor';
import { NEW_SKILL, useSkillEdits } from '@mastra/playground-ui/domains/skills/use-skill-edits';

const edits = useSkillEdits(NEW_SKILL);
<SkillEditor edits={edits} status={status} saving={pending} onCreate={create} />;
```

The `NewSkillDraft` type is now `SkillDraft` from `use-skill-edits`.
