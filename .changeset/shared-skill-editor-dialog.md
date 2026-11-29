---
'@mastra/playground-ui': minor
---

Replaced `SkillCreateDialog` with `SkillEditorDialog`, which draws Factory's skill editor (inline name and description, markdown instructions, and a save bar once something changes) in a dialog. Removed `SkillSaveButton` (`domains/skills/skill-save-button`); the save bar replaces it. `NewSkillEditor`, `SkillEditor`, `SkillSaveBar`, `useNewSkillDraft` and `useSkillEdits` are shared so other hosts can draw the same editor over their own APIs.

The dialog now owns its fields, so hosts pass callbacks that receive the values instead of form state:

```tsx
// Before
import { SkillCreateDialog } from '@mastra/playground-ui/domains/skills/skill-create-dialog';

<SkillCreateDialog
  fields={fields}
  editing={Boolean(skill)}
  pending={pending}
  error={error}
  onClose={close}
  onCreate={save}
/>;

// After
import { SkillEditorDialog } from '@mastra/playground-ui/domains/skills/skill-create-dialog';

<SkillEditorDialog
  skill={skill} // { name, description, instructions }; omit to create one
  status="Changes apply to every agent using this skill."
  pending={pending}
  error={error}
  onClose={close}
  onCreate={({ name, description, instructions }) => create({ name, description, instructions })}
  onSave={({ description, instructions }) => update({ description, instructions })}
/>;
```
