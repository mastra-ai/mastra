import type {
  InstalledBoardInfo,
  IntakeDryRunResponse,
  IntakeOrderResponse,
  IntakeRouteListResponse,
  IntakeSkippedResponse,
  IntakeTestResponse,
  ReplaceBoardBody,
  StoredBoardResponse,
} from '@mastra/client-js';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import {
  BoardHeaderSkeleton,
  CanvasFrame,
  PhaseFlowSkeleton,
  CanvasToolbar,
  DraftBar,
  LeaveDialog,
  TestInput,
  usePhoneLayout,
  draftChanged,
  movePhase,
  phaseHasProblem,
  removePhase,
  withExitOutcome,
  withNextPhases,
  boardName,
  boardParts,
} from '../index';
import type { PhaseToolChanges, StoredPhaseInfo, BoardDraft, RuleEvent } from '../index';
import { useBoardWrite } from './board-actions';
import { BoardSettingsHeader } from './board-header';
import { useBoardSettingsHost } from './board-settings-host';
import { BoardSettingsTabs } from './board-settings-tabs';
import { readCanvasFocus } from './canvas-focus';
import type { CanvasFocus } from './canvas-focus';
import { canvasModel, emphasisOf, orderNote } from './canvas-model';
import type { RuleLine, RuleSkips } from './canvas-model';
import { CanvasPanel } from './canvas-panel';
import { BoardSettingsOtherBoards } from './other-boards';
import { BoardSettingsPhaseFlow } from './phase-flow';
import type { PhaseRunners } from './phase-runners';
import { useBoardDraft } from './use-board-draft';
import { useUnfinishedFields } from './use-unfinished-fields';
import { EmptyState } from '@/ds/components/EmptyState';

/** Why the draft can't be saved yet, or undefined when it can. */
function saveHold(draft: BoardDraft, toFix: readonly StoredPhaseInfo[]): string | undefined {
  if (draft.name.trim() === '') return 'Name the board to save.';
  if (toFix.length === 0) return undefined;
  return `Fix ${toFix.map(candidate => candidate.name || candidate.key).join(', ')} to save.`;
}

/** A navigation away from the board's settings the host holds while the draft has edits. */
export interface BoardLeaveRequest {
  onStay: () => void;
  onLeave: () => void;
}

export interface BoardCanvasProps {
  factoryId: string;
  boardId: string;
  phaseKey: string | undefined;
  response: StoredBoardResponse;
  /** The project's boards, from the catalog; empty until it loads. */
  boards: readonly InstalledBoardInfo[];
  /** The project's rules; absent when they couldn't be read, so the canvas draws none and says so. */
  rules: IntakeRouteListResponse | undefined;
  /** The order intake asks the boards in; absent, the canvas doesn't say where the board stands. */
  order?: IntakeOrderResponse;
  /** What the saved rules filed in the last 30 days; absent, the rules show no counts. */
  dryRun?: IntakeDryRunResponse;
  /** What the rules skipped in the last 30 days; absent, no rule shows skips. */
  skipped?: IntakeSkippedResponse;
  /** The cards in each phase now, from the view `boardCanvasPhasesRequest` names; absent, no totals show. */
  cards?: readonly { phase: string; total: number }[];
  /** Where the open test's item goes under the saved rules, which the canvas lights up. */
  tested?: IntakeTestResponse;
  /** What the phase panel offers to run a phase on. */
  runners: PhaseRunners;
  /** The side panel for the focused rule, new rule or test (`readCanvasFocus`), which the host renders. */
  focusPanel?: ReactNode;
  /** Set while the host holds a navigation away from the board's unsaved edits. */
  leaveRequest?: BoardLeaveRequest;
  onSave: (body: ReplaceBoardBody) => Promise<unknown>;
  /** Resets the board to its code, sent with the revision it was read at. */
  onReset: (expectedRevision: number) => Promise<unknown>;
  /** Deletes the board, sent with the revision it was read at. The host moves on before the board leaves its cache. */
  onDelete: (expectedRevision: number) => Promise<unknown>;
  /** Whether leaving now would lose edits; the host holds navigation while it is true. */
  onDirtyChange: (dirty: boolean) => void;
  onReload: () => void;
}

/**
 * One board's settings as a canvas: the board's name as the page's title, its phases top to bottom with the rules into
 * each, and a side panel for a phase, or the host's panel for a rule or a test. The board's edits share one draft and
 * save together; rules save from their panel.
 */
function BoardCanvasRoot({
  factoryId,
  boardId,
  phaseKey,
  response,
  boards,
  rules,
  order,
  dryRun,
  skipped,
  cards,
  tested,
  runners,
  focusPanel,
  leaveRequest,
  onSave,
  onReset,
  onDelete,
  onDirtyChange,
  onReload,
}: BoardCanvasProps) {
  const { board, canEdit = false } = response;
  const { draft, setDraft, discard } = useBoardDraft(factoryId, boardId, board);
  const host = useBoardSettingsHost();
  const focus = readCanvasFocus(host.searchParams);
  const save = useBoardWrite(onSave);
  const writes = { reset: useBoardWrite(onReset), remove: useBoardWrite(onDelete) };
  // A save answers with the next revision, which starts a fresh draft: edits made while it's on its way would be lost.
  const locked = save.running || writes.reset.running || writes.remove.running;
  const phone = usePhoneLayout();
  // Rule editors read their rule once, so a discard gives the phase panel fresh ones.
  const [discards, setDiscards] = useState(0);
  const [lane, setLane] = useState<RuleEvent>();

  const readOnly = !canEdit || !board.editable;
  const frozen = readOnly || locked;
  const phase = phaseKey ? draft.phases.find(candidate => candidate.key === phaseKey) : undefined;
  const title = draft.name || board.name;
  const open = (nextPhase?: string, nextFocus?: CanvasFocus) =>
    host.navigate(host.configHref(boardId, nextPhase, nextFocus));

  // Condition rows live in the phase panel's editors, so a half-filled row only counts until that panel closes. The
  // panel moves between a dock and a phone's sheet across the breakpoint, which remounts its editors empty.
  const phasePage = phase && `${phase.key}:${board.revision ?? 'code'}:${discards}:${phone ? 'phone' : 'wide'}`;
  const unfinished = useUnfinishedFields(phasePage);

  // A half-filled condition counts as an edit: leaving would lose it.
  const changed = !readOnly && (draftChanged(draft, board) || unfinished.fields.length > 0);
  const toFix = draft.phases.filter(
    candidate => phaseHasProblem(candidate, draft.phases) || (candidate === phase && unfinished.fields.length > 0),
  );
  const hold = saveHold(draft, toFix);
  const stale = save.refusal?.code === 'revision_mismatch';

  useEffect(() => {
    onDirtyChange(changed);
    // An unmounted canvas holds no edits the host should guard.
    return () => onDirtyChange(false);
  }, [changed, onDirtyChange]);

  const discardEdits = () => {
    discard();
    setDiscards(count => count + 1);
  };
  const updatePhase = (next: StoredPhaseInfo) =>
    setDraft(current => ({
      ...current,
      phases: current.phases.map(candidate => (candidate.key === next.key ? next : candidate)),
    }));

  const updateTools = (changes: PhaseToolChanges) =>
    setDraft(current => ({
      ...current,
      phases: current.phases.map(candidate =>
        changes.has(candidate.key) ? { ...candidate, tools: changes.get(candidate.key) ?? null } : candidate,
      ),
    }));

  const filed = new Map(
    (dryRun?.boards ?? []).flatMap(entry => entry.rules.map(rule => [rule.routeId, rule.filed] as const)),
  );
  const skips = new Map<string, RuleSkips>((skipped?.skipped ?? []).map(skip => [skip.routeId, skip]));
  const totals = new Map((cards ?? []).map(entry => [entry.phase, entry.total] as const));
  const model = canvasModel({
    boardKey: boardId,
    phases: draft.phases,
    rules: rules?.intakeRoutes,
    flow: boardParts(boards.find(entry => entry.id === boardId)),
    filed,
    skips,
  });
  const selectedRule = focus && 'rule' in focus ? focus.rule : undefined;
  const selectedPhase = focus ? undefined : phase?.key;
  const subject = focus && 'test' in focus ? focus.test : undefined;
  const emphasis = emphasisOf(model, draft.phases, {
    phase: selectedPhase,
    rule: selectedRule,
    test: !selectedRule && tested ? { boardKey: boardId, result: tested } : undefined,
    lane,
  });
  const landing = (line: RuleLine) => {
    const away = line.rule.target.moveToBoardKey;
    if (away && away !== boardId) {
      const other = boards.find(candidate => candidate.id === away);
      return other ? boardName(other) : away;
    }
    const key = line.rule.target.phaseKey ?? draft.phases[0]?.key;
    return draft.phases.find(candidate => candidate.key === key)?.name ?? 'a removed phase';
  };
  const lanes = { note: (line: RuleLine) => orderNote(line, model.lines, landing), onPeek: setLane };

  return (
    <>
      <CanvasFrame
        label={`${title} settings`}
        tabs={<BoardSettingsTabs boardId={boardId} active="settings" />}
        header={
          <BoardSettingsHeader
            board={board}
            draft={draft}
            readOnly={frozen}
            manageable={!readOnly}
            locked={locked}
            writes={writes}
            rulesUnavailable={rules === undefined}
            onChange={patch => setDraft(current => ({ ...current, ...patch }))}
          />
        }
        panel={
          focus || phaseKey
            ? {
                content: focus ? (
                  focusPanel
                ) : (
                  <CanvasPanel
                    boardId={boardId}
                    phase={phase}
                    phasePage={phasePage}
                    phases={draft.phases}
                    boardTitle={title}
                    codeBehaviour={board.codeBehaviour}
                    skills={host.skills}
                    runners={runners}
                    disabled={frozen}
                    totals={totals}
                    onClose={() => open()}
                    onChange={updatePhase}
                    onTools={updateTools}
                    unfinished={unfinished.fields}
                    onUnfinished={unfinished.mark}
                    onRemove={key => {
                      setDraft(current => ({ ...current, phases: removePhase(current.phases, key) }));
                      open();
                    }}
                  />
                ),
                onClose: () => open(),
              }
            : undefined
        }
        bar={
          <>
            {changed && (
              <DraftBar
                hold={hold}
                stale={stale}
                error={save.refusal?.reasons}
                saving={save.running}
                onSave={() =>
                  save.send({
                    name: draft.name,
                    description: draft.description,
                    phases: draft.phases,
                    expectedRevision: board.revision ?? 0,
                  })
                }
                onDiscard={discardEdits}
                onReload={onReload}
              />
            )}
            <CanvasToolbar>
              <TestInput key={subject} defaultValue={subject} onTest={test => open(undefined, { test })} />
            </CanvasToolbar>
          </>
        }
      >
        <div className="flex flex-col gap-16">
          <BoardSettingsPhaseFlow
            factoryId={factoryId}
            boardId={boardId}
            model={model}
            boards={boards}
            totals={totals}
            emphasis={emphasis}
            lanes={lanes}
            selectedPhase={selectedPhase}
            selectedRule={selectedRule}
            problems={new Set(toFix.map(candidate => candidate.key))}
            rulesEditable={rules?.canEdit ?? false}
            order={order}
            skills={host.skills?.skills}
            edit={
              frozen
                ? undefined
                : {
                    required: key => new Set(board.codeBehaviour?.[key]?.requiredNextPhases),
                    onMoves: (key, nextPhases) =>
                      setDraft(current => ({
                        ...current,
                        phases: current.phases.map(candidate =>
                          candidate.key === key
                            ? withExitOutcome(withNextPhases(candidate, nextPhases), current.phases)
                            : candidate,
                        ),
                      })),
                    onReorder: (from, to) =>
                      setDraft(current => ({ ...current, phases: movePhase(current.phases, from, to) })),
                    onAdd: (added, at, show) => {
                      setDraft(current => ({
                        ...current,
                        phases: [
                          ...current.phases.slice(0, at),
                          { ...added, kind: 'resting', nextPhases: [] },
                          ...current.phases.slice(at),
                        ],
                      }));
                      if (show) open(added.key);
                    },
                  }
            }
          />
          <BoardSettingsOtherBoards
            factoryId={factoryId}
            boardId={boardId}
            boards={boards}
            leaving={model.leaving}
            stray={model.stray}
            strayIncoming={model.strayIncoming}
            emphasis={line => emphasis.line(line)}
            outside={emphasis.outside}
            lanes={lanes}
          />
        </div>
      </CanvasFrame>
      <LeaveDialog
        boardName={board.name}
        open={leaveRequest !== undefined}
        onStay={() => leaveRequest?.onStay()}
        onLeave={() => {
          discard();
          leaveRequest?.onLeave();
        }}
      />
    </>
  );
}

/** The canvas while the board, the catalog and the rules load: its tabs, header and phases as placeholders. */
function BoardCanvasSkeleton({ boardId }: { boardId: string }) {
  return (
    <CanvasFrame
      label="Board settings"
      tabs={<BoardSettingsTabs boardId={boardId} active="settings" />}
      header={<BoardHeaderSkeleton />}
    >
      <PhaseFlowSkeleton />
    </CanvasFrame>
  );
}

/** The canvas for a board the project doesn't have installed, keeping its tabs in place. */
function BoardCanvasUnavailable({ boardId }: { boardId: string }) {
  return (
    <BoardCanvasStatus boardId={boardId}>
      <EmptyState
        variant="fill"
        titleSlot={<span role="alert">Board unavailable: this board is not installed.</span>}
      />
    </BoardCanvasStatus>
  );
}

export interface BoardCanvasErrorProps {
  boardId: string;
  /** The host's error view for the failed read, with its retry. */
  children: ReactNode;
}

/** The canvas when the board can't load, keeping its tabs in place so switching views never drops them. */
function BoardCanvasError({ boardId, children }: BoardCanvasErrorProps) {
  return <BoardCanvasStatus boardId={boardId}>{children}</BoardCanvasStatus>;
}

function BoardCanvasStatus({ boardId, children }: { boardId: string; children: ReactNode }) {
  return (
    <CanvasFrame
      label="Board settings"
      tabs={<BoardSettingsTabs boardId={boardId} active="settings" />}
      status={children}
    />
  );
}

export const BoardCanvas = Object.assign(BoardCanvasRoot, {
  Skeleton: BoardCanvasSkeleton,
  Unavailable: BoardCanvasUnavailable,
  Error: BoardCanvasError,
});
