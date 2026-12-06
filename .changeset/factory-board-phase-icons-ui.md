---
'@mastra/playground-ui': minor
---

Factory boards and phases now show the icon and color stored on them, and people can change both. Click a phase's icon in its settings panel, or the board's icon in its header, to open the `IconPicker`. "Default icon" clears the choice. `FactoryBoardsNav` items take an optional `icon`; pass `board.icon` from the board catalog to show it in the nav. A phase with no icon, or one this build doesn't know, draws its kind's default: resting is neutral, working is blue and terminal is green. Lane header bands and stage colors follow the phase's color.

The icon catalog gains `circle-arrow`, `burst`, `merge-request`, `progress-quarter`, `progress-half`, `circle-check`, `circle-x` and `circle-dashed`, so any picker can use Factory's stage art.

**Removed from `@mastra/playground-ui/domains/factory`**

- Removed `BoardStageIcon`, `IntakeIcon`, `phaseIconKind`, `boardPhaseIconKind`, `stageTone`, `StageTone`, `stageTintClass`, `stageStrongTintClass`, `stageHeaderTintClass` and `stageColorClass`. Use `PhaseIcon`, `phaseAppearance`, `phaseLookOf`, `laneTintClass`, `laneStrongTintClass`, `laneHeaderTintClass` and `phaseColorClass`, which take the phase's `kind` and `icon`:

  ```tsx
  // Before
  <BoardStageIcon stage={stage} kind={phaseIconKind(board.id, kind)} />
  // After
  <PhaseIcon {...phaseLookOf(board, stage)} />
  ```

- Removed the `boardId` prop from `NextPhases`, `PhaseWalkthrough`, `PhaseSetupCard`, `NewPhaseCard`, `PhaseHeader`, `PhaseRunsPanel`, `PhaseSettingsPanel` and `PhasePanel`. It only picked the art, which now comes from each phase. `PhaseMovesPicker` takes the phase's `kind` and `icon` instead of `boardId`.
- `CardStagePhase`, `FlowPhase`, `MovesGraphPhase`, `PanelPhase`, `PhaseOutline` and `RuleTargetPhase` carry an optional `icon` next to `kind`.
