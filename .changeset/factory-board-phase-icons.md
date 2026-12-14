---
'@mastra/factory': minor
---

Boards and phases can now carry an icon and a hue. Set `icon` on a board or a phase in `defineBoard`; names autocomplete and a misspelled one is a type error. `hue` is a whole number of degrees from 0 to 359, and `ICON_HUES` from `@mastra/factory/boards` names the picker's presets. Leave it out for neutral:

```ts
defineBoard({
  id: 'bugs',
  name: 'Bugs',
  icon: { name: 'bug', hue: 24 },
  phases: {
    reported: { name: 'Reported', kind: 'resting', icon: { name: 'flag', hue: 44 }, nextPhases: ['fixing'] },
    // ...
  },
});
```

The server stores each board's and phase's icon in two columns, `icon_name` and `icon_hue`, and the board, catalog and save routes carry it as `icon: { name, hue } | null`. A saved icon name is checked for shape only (a lowercase slug up to 64 characters), so a server accepts icon names added by a newer UI. A malformed icon answers `422 invalid_board` naming the field.

The Work board now declares its lane icons in code. Existing projects get them once through migration `0009_work_phase_icons`, which the migrate command and a project's first load both run. It only fills phases with no icon, so an icon someone picked is kept. Boards you declared yourself get newly added code icons when you reset them.
