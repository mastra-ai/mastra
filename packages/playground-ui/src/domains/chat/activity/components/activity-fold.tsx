import type { LucideIcon } from 'lucide-react';
import { useRef, useState } from 'react';
import type { ReactNode } from 'react';

import type { ActivityCallState } from '../model/activity-members';
import {
  callsOutcome,
  currentWords,
  liveWords,
  outcomeText,
  settledWords,
  stretchPose,
  wordsName,
} from '../model/activity-words';
import type { ActivityWords, ToolSource } from '../model/activity-words';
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
import type { ActivityAppearance, ActivityStatus } from '@/ds/components/ai/activity';
import { Unwatched } from '@/ds/components/Arrival';
import { Shimmer, useJoinedShimmer } from '@/ds/components/Shimmer';
import { Txt } from '@/ds/components/Txt';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { cn } from '@/lib/utils';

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
  /**
   * A line that stays still while its words change: no glyph, only the changed part rolls, the latest call named
   * between calls, and the chevron on hover. Shorthand for the four props below; any of them set on its own wins.
   */
  calm?: boolean;
  /** The glyph before the words. `false` leaves it out, so the words start the line. Defaults to `true`. */
  glyph?: boolean;
  /**
   * Rolls only the part of the words that changed: the file in "Reading a.ts" → "Reading b.ts". By default the whole
   * line rolls on any change.
   */
  rollChangedPart?: boolean;
  /**
   * What a live line says between calls: `thinking` (the default) "Thinking"; `latest-call` keeps naming the latest
   * call, so the verb stays put until the next one starts.
   */
  betweenCalls?: 'thinking' | 'latest-call';
  /** When the chevron shows: `always` (the default), or `hover` while the line is open, hovered or focused. */
  disclosure?: 'always' | 'hover';
  /** Names the integration a call comes from, so the line reads "Using Slack" rather than the tool's name. */
  source?: ToolSource;
  /** `inline` (the default) reads as text beside the reply; `row` sits on a hover surface like other activity rows. */
  appearance?: ActivityAppearance;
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

/**
 * Words that roll on their own when `text` changes, so whatever sits beside them stays put. A part inside another
 * passes the outer part's text as `within`: when both change, the outer one rolls them together.
 */
function RollingPart({
  text,
  within,
  animates,
  children,
}: {
  text: string;
  within?: string;
  animates: boolean;
  children: ReactNode;
}) {
  const box = useRef<HTMLSpanElement>(null);
  const said = useRef<HTMLSpanElement>(null);
  useRollingWords(box, said, text, animates, { widthAtOnce: true, within });
  return (
    <span ref={box} className="relative flex min-w-0">
      <span ref={said} className="flex min-w-0">
        {children}
      </span>
    </span>
  );
}

/** What the line says: what a live run is doing (keeping the latest call between calls, if asked), or what it did. */
function lineWords({
  calls,
  live,
  elapsedMs,
  betweenCalls,
  source,
}: {
  calls: readonly ActivityCallState[];
  live: boolean;
  elapsedMs?: number;
  betweenCalls: 'thinking' | 'latest-call';
  source?: ToolSource;
}): ActivityWords {
  if (!live) return settledWords(calls, elapsedMs, source);
  if (betweenCalls === 'latest-call') return currentWords(calls, source);
  return liveWords(calls, source);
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
  calm = false,
  glyph = !calm,
  rollChangedPart = calm,
  betweenCalls = calm ? 'latest-call' : 'thinking',
  disclosure = calm ? 'hover' : 'always',
  source,
  appearance = 'inline',
  children,
}: ActivityFoldProps) {
  const [animates] = useState(live);
  const words = lineWords({ calls, live, elapsedMs, betweenCalls, source });
  const outcome = callsOutcome(calls);
  const failed = !live && outcome.failed > 0;
  const outcomeLabel = live ? '' : outcomeText(outcome, calls.length);
  const spoken = [words.label, words.detail, words.duration, failed, outcomeLabel].join('\u0000');
  const pose = indicator ? stretchPose(calls, live) : undefined;
  const box = useRef<HTMLSpanElement>(null);
  const said = useRef<HTMLSpanElement>(null);
  const line = useRef<HTMLSpanElement>(null);
  const relative = useRelativePaths();
  useFadingEdge(said, spoken);
  useJoinedShimmer(line, spoken);
  useRollingWords(box, said, spoken, animates && !rollChangedPart);

  return (
    <Activity
      data-slot={slot}
      appearance={appearance}
      prominent={prominent}
      status={foldStatus(live, failed)}
      open={foldable && open}
      onOpenChange={onOpenChange}
      foldable={foldable}
      aria-label={wordsName({ ...words, detail: words.detail && relative(words.detail) })}
    >
      <ActivityTrigger>
        <ActivityHeader>
          {glyph && (
            <ActivityIcon>
              <FoldIcon pose={pose} animates={animates} live={live} fallback={words.icon} />
            </ActivityIcon>
          )}
          <span ref={box} className="relative flex min-w-0">
            {/* The line clips what it says to the box and fades the words it hides; `py-1` keeps descenders inside
                the clip. The shimmer sweeps the words inside it, so a rolled-out copy of the line keeps its sweep. */}
            <span ref={said} className="-my-1 flex min-w-0 overflow-hidden py-1">
              <Shimmer ref={line} active={live && !rollChangedPart}>
                <span className="flex items-center gap-2">
                  <Unwatched>
                    {rollChangedPart ? (
                      // A new verb rolls the whole phrase; a new file under the same verb rolls only the file.
                      // Each shimmer sits inside what moves: moving text under a shimmer's clip paints blank. Joined,
                      // they still sweep the line as one.
                      <RollingPart text={words.label} animates={animates}>
                        <Shimmer active={live} joined className="min-w-0">
                          <ActivityLabel clip>{words.label}</ActivityLabel>
                        </Shimmer>
                        <RollingPart text={words.detail ?? ''} within={words.label} animates={animates}>
                          {words.detail && (
                            <Shimmer active={live} joined className="ml-2 min-w-0">
                              <ActivityDetail clip>{words.detail}</ActivityDetail>
                            </Shimmer>
                          )}
                        </RollingPart>
                      </RollingPart>
                    ) : (
                      <>
                        <ActivityLabel clip>{words.label}</ActivityLabel>
                        {words.detail && <ActivityDetail clip>{words.detail}</ActivityDetail>}
                      </>
                    )}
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
          {disclosure === 'hover' ? (
            <span
              className={cn(
                'flex transition-opacity motion-reduce:transition-none',
                !open &&
                  'opacity-0 group-hover/row:opacity-100 group-has-focus-visible/row:opacity-100 pointer-coarse:opacity-100',
              )}
            >
              <ActivityDisclosure />
            </span>
          ) : (
            <ActivityDisclosure />
          )}
        </ActivityHeader>
      </ActivityTrigger>
      {children}
    </Activity>
  );
}
