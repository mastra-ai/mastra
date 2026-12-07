import type { LucideIcon } from 'lucide-react';
import { useRef, useState } from 'react';
import type { ReactNode } from 'react';

import type { ActivityCallState } from '../model/activity-members';
import { callsOutcome, liveWords, outcomeText, settledWords, stretchPose, wordsName } from '../model/activity-words';
import { useFadingEdge } from './use-fading-edge';
import { useRollingWords } from './use-rolling-words';
import { AgentIndicator, agentGlyph } from '@/ds/components/AgentIndicator';
import type { AgentIndicatorState } from '@/ds/components/AgentIndicator';
import {
  Activity,
  ActivityDetail,
  ActivityDisclosure,
  ActivityHeader,
  ActivityIcon,
  ActivityLabel,
  ActivityTrigger,
  useRelativePaths,
} from '@/ds/components/ai/activity';
import type { ActivityStatus } from '@/ds/components/ai/activity';
import { Unwatched } from '@/ds/components/Arrival';
import { Shimmer } from '@/ds/components/Shimmer';
import { Txt } from '@/ds/components/Txt';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';

export interface ActivityFoldProps {
  calls: readonly ActivityCallState[];
  indicator?: boolean;
  live: boolean;
  elapsedMs?: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  foldable: boolean;
  /** Reads at answer size. */
  prominent?: boolean;
  slot?: string;
  children: ReactNode;
}

function FoldIcon({
  pose,
  animates,
  live,
  fallback: Fallback,
}: {
  pose?: AgentIndicatorState;
  animates: boolean;
  live: boolean;
  fallback: LucideIcon;
}) {
  if (!pose) return <Fallback aria-hidden />;
  if (!animates) {
    const Glyph = agentGlyph(pose);
    return <Glyph />;
  }
  return <AgentIndicator state={pose} still={!live} />;
}

function foldStatus(live: boolean, failed: boolean): ActivityStatus {
  if (live) return 'running';
  return failed ? 'error' : 'idle';
}

/** A line that says what its calls are doing, or did, and folds what it summarises. */
export function ActivityFold({
  calls,
  indicator = false,
  live,
  elapsedMs,
  open,
  onOpenChange,
  foldable,
  prominent = false,
  slot,
  children,
}: ActivityFoldProps) {
  const [animates] = useState(live);
  const words = live ? liveWords(calls) : settledWords(calls, elapsedMs);
  const outcome = callsOutcome(calls);
  const failed = !live && outcome.failed > 0;
  const outcomeLabel = live ? '' : outcomeText(outcome, calls.length);
  const spoken = [words.label, words.detail, words.duration, failed, outcomeLabel].join('\u0000');
  const pose = indicator ? stretchPose(calls, live) : undefined;
  const box = useRef<HTMLSpanElement>(null);
  const said = useRef<HTMLSpanElement>(null);
  const relative = useRelativePaths();
  useFadingEdge(said, spoken);
  useRollingWords(box, said, spoken, animates);

  return (
    <Activity
      data-slot={slot}
      appearance="inline"
      prominent={prominent}
      status={foldStatus(live, failed)}
      open={foldable && open}
      onOpenChange={onOpenChange}
      foldable={foldable}
      aria-label={wordsName({ ...words, detail: words.detail && relative(words.detail) })}
    >
      <ActivityTrigger>
        <ActivityHeader>
          <ActivityIcon>
            <FoldIcon pose={pose} animates={animates} live={live} fallback={words.icon} />
          </ActivityIcon>
          <span ref={box} className="relative flex min-w-0">
            {/* The line clips what it says to the box and fades the words it hides; `py-1` keeps descenders inside
                the clip. The shimmer sweeps the words inside it, so a rolled-out copy of the line keeps its sweep. */}
            <span ref={said} className="-my-1 flex min-w-0 overflow-hidden py-1">
              <Shimmer active={live}>
                <span className="flex items-center gap-2">
                  <Unwatched>
                    <ActivityLabel clip>{words.label}</ActivityLabel>
                    {words.detail && <ActivityDetail clip>{words.detail}</ActivityDetail>}
                    {words.duration && <ActivityLabel numeric>{words.duration}</ActivityLabel>}
                    {failed && (
                      <IconCrossMedium
                        role="img"
                        aria-label="Failed"
                        tone="destructive"
                        className="size-icon-sm shrink-0"
                      />
                    )}
                    {outcomeLabel && (
                      <Txt as="span" variant={prominent ? 'body-sm' : 'meta'} tone="muted" numeric className="shrink-0">
                        {outcomeLabel}
                      </Txt>
                    )}
                  </Unwatched>
                </span>
              </Shimmer>
            </span>
          </span>
          <ActivityDisclosure />
        </ActivityHeader>
      </ActivityTrigger>
      {children}
    </Activity>
  );
}
