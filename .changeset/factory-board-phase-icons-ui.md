---
'@mastra/playground-ui': minor
---

Factory boards and phases now show the icon and hue stored on them, and people can change both. Click a phase's icon in its settings panel, or the board's icon in its header, to open the `IconPicker`. "Default icon" clears the choice. The boards nav shows each board's icon. A phase with no icon, or one this build doesn't know, draws its kind's default: resting is neutral, working is blue and terminal is green. Lane header bands and stage colors follow the phase's hue. A hue is a whole number of degrees, and the theme sets its lightness and chroma, so any hue reads in both dark and light.

The icon catalog gains `circle-arrow`, `burst`, `merge-request`, `progress-quarter`, `progress-half`, `circle-check`, `circle-x` and `circle-dashed`, so any picker can use Factory's stage art.

**Changed in `@mastra/playground-ui/components/IconPicker`**

- An icon's color is now a hue: `{ name, hue? }`, a whole number of degrees from 0 to 359, instead of `{ name, color }`. Without a hue it draws neutral. `ICON_HUES` names the presets the picker offers and replaces `ICON_COLORS`. `IconColor` is removed. `IconPicker` takes `defaultHue` instead of `defaultColor`:

  ```tsx
  // Before
  <IconPicker value={{ name: 'rocket', color: 'orange' }} defaultColor="blue" onValueChange={save} />
  // After
  <IconPicker value={{ name: 'rocket', hue: ICON_HUES.orange }} defaultHue={ICON_HUES.blue} onValueChange={save} />
  ```

**Removed from `@mastra/playground-ui/domains/factory`**

- Removed `BoardStageIcon`, `IntakeIcon`, `phaseIconKind`, `boardPhaseIconKind`, `stageTone`, `StageTone`, `stageTintClass`, `stageStrongTintClass`, `stageHeaderTintClass` and `stageColorClass`. Use `PhaseIcon`, `phaseAppearance`, `phasePaint`, `phaseLookOf` and `laneHeaderTintClass`, which take the phase's `kind` and `icon`. `phasePaint` returns the classes and the `style` that sets `--icon-hue`; put both on the element:

  ```tsx
  // Before
  <BoardStageIcon stage={stage} kind={phaseIconKind(board.id, kind)} />
  // After
  <PhaseIcon {...phaseLookOf(board, stage)} />
  ```

- Removed the `boardId` prop from `NextPhases`, `PhaseWalkthrough`, `PhaseSetupCard`, `NewPhaseCard`, `PhaseHeader`, `PhaseRunsPanel`, `PhaseSettingsPanel` and `PhasePanel`. It only picked the art, which now comes from each phase. `PhaseMovesPicker` takes the phase's `kind` and `icon` instead of `boardId`.
- `CardStagePhase`, `FlowPhase`, `MovesGraphPhase`, `PanelPhase`, `PhaseOutline` and `RuleTargetPhase` carry an optional `icon` next to `kind`.
- `FactoryBoardsNav` takes the catalog's boards as they are, plus a `boardHref` function, so a host no longer copies board fields into nav items and new board fields reach the nav on their own. It lists the default board first, and `headerAction` is now a function that receives the board in view, or else the default board. `defaultBoard(boards)` names that board for hosts that open one, such as a bare Factory page:

  ```tsx
  // Before
  <FactoryBoardsNav
    boards={orderedBoards(catalog).map(board => ({ id: board.id, title: board.title, href: boardPath(board.id) }))}
    headerAction={configured && <SettingsButton board={configured} />}
  />
  // After
  <FactoryBoardsNav
    boards={catalog}
    boardHref={board => boardPath(board.id)}
    headerAction={board => <SettingsButton board={board} />}
  />
  ```
