import { PhaseNotFoundPanel, canRemovePhase, kindLocked } from '../index';

import type { PhaseToolChanges, StoredBoardInfo, StoredPhaseInfo, RuleField } from '../index';
import type { BoardSettingsSkills } from './board-settings-host';
import { useBoardSettingsHost } from './board-settings-host';
import { PhasePanel } from './phase-panel';
import type { PhaseRunners } from './phase-runners';

interface CanvasPanelProps {
  boardId: string;
  /** The phase the page names; undefined when the board has no such phase. */
  phase: StoredPhaseInfo | undefined;
  /** What the phase panel's editors start over on: another phase, a new revision, a discard or a breakpoint. */
  phasePage: string | undefined;
  phases: StoredPhaseInfo[];
  boardTitle: string;
  codeBehaviour: StoredBoardInfo['codeBehaviour'];
  skills: BoardSettingsSkills | undefined;
  runners: PhaseRunners;
  disabled: boolean;
  totals: ReadonlyMap<string, number>;
  onClose: () => void;
  onChange: (phase: StoredPhaseInfo) => void;
  onTools: (changes: PhaseToolChanges) => void;
  /** The rule fields with a half-filled condition row on the open phase. */
  unfinished: readonly RuleField[];
  onUnfinished: (field: RuleField, unfinished: boolean) => void;
  onRemove: (phaseKey: string) => void;
}

/** The canvas's side panel for the open phase, or that the phase is gone. A rule or test's panel is the host's. */
export function CanvasPanel({
  boardId,
  phase,
  phasePage,
  phases,
  boardTitle,
  codeBehaviour,
  skills,
  runners,
  disabled,
  totals,
  onClose,
  onChange,
  onTools,
  unfinished,
  onUnfinished,
  onRemove,
}: CanvasPanelProps) {
  const host = useBoardSettingsHost();
  if (phase) {
    const removable = !disabled && canRemovePhase(phases, phase.key, codeBehaviour);
    return (
      <PhasePanel
        // Each phase gets its own editors, so state one phase's editors hold never shows on another's panel.
        key={phasePage}
        phase={phase}
        phases={phases}
        requiredNextPhases={codeBehaviour?.[phase.key]?.requiredNextPhases ?? []}
        kindLocked={kindLocked(phases, phase.key, codeBehaviour)}
        skills={skills?.skills}
        skillsEditable={skills?.canEdit ?? false}
        runners={runners}
        boardId={boardId}
        disabled={disabled}
        total={totals.get(phase.key)}
        unfinished={unfinished}
        onChange={onChange}
        onTools={onTools}
        onUnfinished={onUnfinished}
        onRemove={removable ? () => onRemove(phase.key) : undefined}
        onClose={onClose}
      />
    );
  }
  return (
    <PhaseNotFoundPanel
      boardTitle={boardTitle}
      boardHref={host.configHref(boardId)}
      LinkComponent={host.LinkComponent}
    />
  );
}
