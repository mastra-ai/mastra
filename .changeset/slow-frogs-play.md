---
'@mastra/playground-ui': minor
---

Improved `RuleBuilder`, the display conditions editor, so it matches the design system and is easier to edit.

- Rules sit in a settings card, which becomes an inset inside a dialog. The first rule reads "Where" and each later rule starts with an and/or picker that switches its whole group.
- Drag a rule or group by its grip to move it, within its group or into another one. The rows hold still and a line shows where it will land, as in the dashboard editor. Escape cancels. Click the grip to add a rule above or below, duplicate, move it up or down, into the group above or out of its group, or remove it.
- Hover between two rules to add one there.
- Undo and Redo buttons, and Cmd/Ctrl+Z and Shift+Cmd/Ctrl+Z, step back and forward through changes. Typing in one value counts as a single step.
- Every control now has an accessible name, and number values no longer show the browser spinner.
