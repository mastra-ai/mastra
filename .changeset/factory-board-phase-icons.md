---
'@mastra/factory': minor
---

Boards and phases can now carry an icon and a color. Set `icon` on a board or a phase in `defineBoard`; names and colors autocomplete, and a misspelled one is a type error:

```ts
defineBoard({
  id: 'bugs',
  name: 'Bugs',
  icon: { name: 'bug', color: 'red' },
  phases: {
    reported: { name: 'Reported', kind: 'resting', icon: { name: 'flag', color: 'orange' }, nextPhases: ['fixing'] },
    // ...
  },
});
```

The server stores `icon: { name, color } | null` on each board and phase, and the board, catalog and save routes carry it. A saved icon is checked for shape only (lowercase slugs, up to 64 and 32 characters), so a server accepts icon names added by a newer UI. A malformed icon answers `422 invalid_board` naming the field.

The Work board now declares its lane icons in code. Existing projects get them once through migration `0009_work_phase_icons`, which the migrate command and a project's first load both run. It only fills phases with no icon, so an icon someone picked is kept. Boards you declared yourself get newly added code icons when you reset them.
