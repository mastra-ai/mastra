import type { LucideIcon } from 'lucide-react';
import { useRef, useState } from 'react';
import type { ReactNode } from 'react';

import type { ActivityCallState } from '../model/activity-members';
import { callsOutcome, liveWords, outcomeText, settledWords, stretchPose, wordsName } from '../model/activity-words';
import { useFadingEdge } from './use-fading-edge';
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
import { RollingText } from '@/ds/components/RollingText';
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

const UNTRUNCATED = 'shrink-0 whitespace-nowrap text-clip';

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
  const said = useRef<HTMLSpanElement>(null);
  const relative = useRelativePaths();
  useFadingEdge(said, spoken);

  return (
    <Activity
      data-slot={slot}
      appearance="inline"
      status={foldStatus(live, failed)}
      open={foldable && open}
      onOpenChange={onOpenChange}
      foldable={foldable}
      aria-label={wordsName({ ...words, detail: words.detail && relative(words.detail) })}
    >
      <ActivityTrigger>
        <ActivityHeader>
          <ActivityIcon className={cn(pose && '[&_svg]:size-icon-md')}>
            <FoldIcon pose={pose} animates={animates} live={live} fallback={words.icon} />
          </ActivityIcon>
          <RollingText
            ref={said}
            rollKey={spoken}
            animate={animates}
            shimmer={live}
            className="flex items-center gap-2 overflow-hidden"
          >
            <Unwatched>
              <ActivityLabel className={cn(prominent && 'text-subheading', UNTRUNCATED)}>{words.label}</ActivityLabel>
              {words.detail && (
                <ActivityDetail className={cn(prominent && 'text-body', UNTRUNCATED)}>{words.detail}</ActivityDetail>
              )}
              {words.duration && (
                <ActivityLabel className={cn(prominent && 'text-subheading', 'tabular-nums')}>
                  {words.duration}
                </ActivityLabel>
              )}
              {failed && (
                <IconCrossMedium
                  role="img"
                  aria-label="Failed"
                  className="size-icon-sm shrink-0 text-destructive-foreground"
                />
              )}
              {outcomeLabel && (
                <Txt
                  as="span"
                  variant="meta"
                  tone="muted"
                  className={cn('shrink-0 tabular-nums', prominent && 'text-body-sm')}
                >
                  {outcomeLabel}
                </Txt>
              )}
            </Unwatched>
          </RollingText>
          <ActivityDisclosure />
        </ActivityHeader>
      </ActivityTrigger>
      {children}
    </Activity>
  );
}
