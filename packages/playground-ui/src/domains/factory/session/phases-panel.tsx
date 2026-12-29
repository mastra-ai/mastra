import type { ReactNode } from 'react';

import { phasePaint } from '../board/board-icons';
import { movesGraph } from './moves-graph-model';
import type { MovesGraphEntry, MovesGraphPhase } from './moves-graph-model';
import { elapsedLabel } from './session-layout';
import { panelCardClass } from './thread/workspace-viewer/layout';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ds/components/Collapsible';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { Txt } from '@/ds/components/Txt';
import { iconTones } from '@/ds/icons/icon-tones';
import { cn } from '@/lib/utils';

/** One bar per phase, as wide as the time the card spent in it: what the folded card shows of the graph. */
function PhaseBars({
  history,
  phases,
  now,
}: {
  history: readonly MovesGraphEntry[];
  phases: readonly MovesGraphPhase[];
  now: number;
}) {
  const { lanes, stays } = movesGraph(history, phases, now);
  return (
    <span className="flex w-26 min-w-0 gap-0.5">
      {lanes.map((stage, lane) => {
        const paint = phasePaint(phases.find(phase => phase.id === stage) ?? {});
        const share = stays.filter(stay => stay.lane === lane).reduce((sum, stay) => sum + stay.width, 0);
        return (
          <span
            key={stage}
            data-phase={stage}
            className={cn('h-1.5 min-w-0.75 basis-0 rounded-xs bg-current', iconTones[paint.tone])}
            style={{ ...paint.style, flexGrow: share }}
          />
        );
      })}
    </span>
  );
}

/**
 * The phases a card went through, as one card of the session panel. It opens on the graph and folds to a row
 * that keeps the time spent in each phase. Never taller than the panel: past that, the graph scrolls.
 */
export function PhasesPanel({
  history,
  phases,
  now,
  defaultOpen = true,
  children,
}: {
  history: readonly MovesGraphEntry[];
  phases: readonly MovesGraphPhase[];
  now: number;
  defaultOpen?: boolean;
  /** The open card's body: `MovesGraph`, or what the host says in its place. */
  children: ReactNode;
}) {
  const { stays } = movesGraph(history, phases, now);
  const first = stays[0];
  const last = stays.at(-1);
  return (
    // Gives way after the panel's first card does, down to its own header.
    <section aria-label="Phases" className={cn(panelCardClass, 'flex min-h-11 shrink flex-col overflow-hidden')}>
      <Collapsible defaultOpen={defaultOpen} className="min-h-0">
        <CollapsibleTrigger inset="sm" variant="body-sm" tone="ink" className="group/phases w-full shrink-0">
          <span className="flex h-control-sm min-w-0 grow items-center gap-3 px-0.5">
            Phases{' '}
            <span
              aria-hidden
              className="ml-auto transition-opacity duration-normal group-aria-expanded/phases:opacity-0 motion-reduce:transition-none"
            >
              <PhaseBars history={history} phases={phases} now={now} />
            </span>
            {first && last ? (
              <Txt as="span" variant="caption" tone="muted" numeric className="shrink-0">
                {elapsedLabel(first.from, last.to)}
              </Txt>
            ) : null}
            <DisclosureChevron tone="muted" className="size-icon-sm" />
          </span>
        </CollapsibleTrigger>
        <CollapsibleContent fill>
          <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pt-1 pb-3">{children}</div>
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}
