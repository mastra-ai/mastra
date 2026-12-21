import { useState } from 'react';

import { PhaseIcon } from '../board/board-icons';
import type { PhaseLook } from '../board/board-icons';
import { elapsedLabel, headerCapsuleClass } from './session-layout';
import { AlertDialog } from '@/ds/components/AlertDialog';
import { Button } from '@/ds/components/Button';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { Txt } from '@/ds/components/Txt';
import { IconChevronDownMedium } from '@/ds/icons/central/IconChevronDownMedium';
import { IconChevronLeftMedium } from '@/ds/icons/central/IconChevronLeftMedium';
import { IconChevronRightMedium } from '@/ds/icons/central/IconChevronRightMedium';
import { useClock } from '@/hooks/use-clock';

/** A phase the card can sit in, drawn with the phase's icon and color. */
export interface CardStagePhase extends PhaseLook {
  id: string;
  name: string;
  /** The agent that runs the phase, when it isn't the default one; shown after the phase's name. */
  agent?: string;
  /** What moving there does; shown under the option. */
  description?: string;
  /** Why the card can't move there right now. Disables the option. */
  blockedReason?: string;
  /** Moving there starts or ends work on the card, so the move asks first. */
  confirmMove?: boolean;
}

export interface CardStageBarProps {
  current: CardStagePhase;
  /** Phases on the card's track, then the stop phases (cancel and the like) below a separator. */
  track: readonly CardStagePhase[];
  stop?: readonly CardStagePhase[];
  previous?: CardStagePhase;
  next?: CardStagePhase;
  /** When the card entered a working phase; shows the time spent there. */
  enteredAt?: number;
  moving?: boolean;
  /** How the time in phase reads; defaults to `<1m`, `20m`, `2h 5m`. */
  elapsed?: (from: number, to: number) => string;
  onMove: (phaseId: string) => void;
}

/** The phase's name with the agent that runs it, for an accessible label: "Planning, run by Gavin". */
function phaseLabel(phase: CardStagePhase): string {
  return phase.agent ? `${phase.name}, run by ${phase.agent}` : phase.name;
}

/** The agent that runs the phase, muted after its name, when it isn't the default one. */
function PhaseAgent({ agent }: { agent: string | undefined }) {
  if (!agent) return null;
  return (
    <Txt as="span" variant="label" tone="muted" truncate>
      {agent}
    </Txt>
  );
}

/**
 * The header pill that shows a card's phase and moves it: back, pick any phase, forward.
 * A move to a phase marked `confirmMove` waits for the person to confirm it.
 */
export function CardStageBar({
  current,
  track,
  stop = [],
  previous,
  next,
  enteredAt,
  moving = false,
  elapsed: formatElapsed = elapsedLabel,
  onMove,
}: CardStageBarProps) {
  const elapsed = useClock(now => (enteredAt === undefined ? undefined : formatElapsed(enteredAt, now)));
  const [pending, setPending] = useState<{ from: string; to: CardStagePhase }>();
  // A move asked about from one phase means nothing once the card is in another:
  // confirming it then would re-enter the new phase and stop its run.
  if (pending && pending.from !== current.id) setPending(undefined);
  const confirming = pending?.from === current.id ? pending.to : undefined;
  const requestMove = (phase: CardStagePhase) => {
    if (phase.confirmMove) setPending({ from: current.id, to: phase });
    else onMove(phase.id);
  };
  const icon = (phase: CardStagePhase) => <PhaseIcon kind={phase.kind} icon={phase.icon} decorative />;
  const option = (phase: CardStagePhase) => {
    const own = phase.id === current.id;
    return (
      <DropdownMenu.RadioItem
        key={phase.id}
        value={phase.id}
        closeOnClick
        aria-label={own ? `${phaseLabel(phase)}, current stage` : `Move to ${phaseLabel(phase)}`}
        multiline
        disabled={!own && phase.blockedReason !== undefined}
      >
        {icon(phase)}
        <div className="flex min-w-0 flex-col">
          <span className="flex min-w-0 gap-1.5">
            <span className="truncate">{phase.name}</span>
            <PhaseAgent agent={phase.agent} />
          </span>
          {own ? null : (
            <Txt as="span" variant="meta" tone="muted">
              {phase.blockedReason ?? phase.description}
            </Txt>
          )}
        </div>
      </DropdownMenu.RadioItem>
    );
  };

  return (
    <div role="group" aria-label="Card stage" className={headerCapsuleClass}>
      {previous ? (
        <NeighbourButton direction="previous" phase={previous} disabled={moving} onMove={requestMove} />
      ) : null}
      <DropdownMenu>
        <DropdownMenu.Trigger
          variant="subtle"
          size="sm"
          aria-label={`Change stage from ${phaseLabel(current)}`}
          disabled={moving}
          className="min-w-0"
        >
          {icon(current)}
          <span className="truncate">{current.name}</span>
          <PhaseAgent agent={current.agent} />
          {elapsed ? (
            <Txt as="span" variant="meta" tone="muted" font="mono">
              {elapsed}
            </Txt>
          ) : null}
          <IconChevronDownMedium aria-hidden />
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="center" className="max-h-(--available-height) w-72">
          <DropdownMenu.RadioGroup
            value={current.id}
            onValueChange={(stage: string) => {
              const phase = [...track, ...stop].find(candidate => candidate.id === stage);
              if (phase && stage !== current.id) requestMove(phase);
            }}
          >
            {track.map(option)}
            {track.length > 0 && stop.length > 0 ? <DropdownMenu.Separator /> : null}
            {stop.map(option)}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu>
      {next ? <NeighbourButton direction="next" phase={next} disabled={moving} onMove={requestMove} /> : null}
      <AlertDialog
        open={confirming !== undefined}
        onOpenChange={open => {
          if (!open) setPending(undefined);
        }}
      >
        {confirming ? (
          <AlertDialog.Content>
            <AlertDialog.Header>
              <AlertDialog.Title>
                Move the card from {current.name} to {confirming.name}?
              </AlertDialog.Title>
              {confirming.description ? (
                <AlertDialog.Description>{confirming.description}</AlertDialog.Description>
              ) : null}
            </AlertDialog.Header>
            <AlertDialog.Footer>
              <AlertDialog.Cancel>Cancel</AlertDialog.Cancel>
              <AlertDialog.Action
                onClick={() => {
                  if (confirming.id !== current.id) onMove(confirming.id);
                }}
              >
                Move to {confirming.name}
              </AlertDialog.Action>
            </AlertDialog.Footer>
          </AlertDialog.Content>
        ) : null}
      </AlertDialog>
    </div>
  );
}

function NeighbourButton({
  direction,
  phase,
  disabled,
  onMove,
}: {
  direction: 'previous' | 'next';
  phase: CardStagePhase;
  disabled: boolean;
  onMove: (phase: CardStagePhase) => void;
}) {
  const action = direction === 'previous' ? `Move back to ${phase.name}` : `Move to ${phase.name}`;
  const reason = phase.blockedReason;
  return (
    <Button
      iconEnd={direction === 'next' ? <IconChevronRightMedium /> : undefined}
      icon={direction === 'previous' ? <IconChevronLeftMedium /> : undefined}
      variant="ghost"
      size="sm"
      aria-label={reason ? `${action}, ${reason}` : action}
      tooltip={reason ?? action}
      disabled={disabled || reason !== undefined}
      onClick={() => onMove(phase)}
      className="shrink-0"
    >
      <span className="hidden @2xl:inline">{phase.name}</span>
    </Button>
  );
}

/** Read-only stage pill for cards the viewer can't move. */
export function CardStageSummary({ phase, note }: { phase: CardStagePhase; note?: string }) {
  return (
    <div role="group" aria-label="Card stage" className={headerCapsuleClass}>
      <span className="flex min-w-0 items-center gap-1.5 px-2 py-1">
        <PhaseIcon kind={phase.kind} icon={phase.icon} decorative />
        <Txt as="span" variant="label" truncate>
          {phase.name}
        </Txt>
        <PhaseAgent agent={phase.agent} />
        {note ? (
          <Txt as="span" variant="meta" tone="muted" truncate>
            {note}
          </Txt>
        ) : null}
      </span>
    </div>
  );
}
