import type { ReactNode } from 'react';
import { Badge } from '@/ds/components/Badge';
import { ScrollArea } from '@/ds/components/ScrollArea';
import { Spinner } from '@/ds/components/Spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import { Txt } from '@/ds/components/Txt';
import { IconChatBubble7 } from '@/ds/icons/central/IconChatBubble7';
import { IconExclamationTriangle } from '@/ds/icons/central/IconExclamationTriangle';
import { IconHand5Finger } from '@/ds/icons/central/IconHand5Finger';
import { cn } from '@/utils/cn';

export type BoardCardStatus =
  | { kind: 'idle' }
  | { kind: 'waiting'; label: string; decisionId: string }
  /** Triage classed the card as non-bug work, so it waits on a maintainer's call. */
  | { kind: 'held'; label: string }
  | { kind: 'busy'; label: string }
  | { kind: 'error'; label: string; detail?: string; retryDecisionId?: string };

/**
 * Card chrome a hover can reveal: the actions menu. Gated on `pointer-fine`
 * because a touch screen has no hover to reveal it with, and stays up while
 * its menu is open.
 */
export const REVEAL_ON_CARD_HOVER =
  'transition-opacity duration-200 ease-out motion-reduce:transition-none pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100 pointer-fine:group-focus-within:opacity-100 pointer-fine:aria-expanded:opacity-100';

export function SessionBadge() {
  return (
    <Badge size="xs" variant="info" emphasis="subtle" icon={<IconChatBubble7 aria-hidden />} className="shrink-0">
      Session
    </Badge>
  );
}

/** `compact` keeps an error to one truncated line (for list rows) and moves the full text into the tooltip. */
export function CardStatus({ status, compact = false }: { status: BoardCardStatus; compact?: boolean }) {
  // A parked run is surfaced by the highlighted "Start suggested run" action, not a status badge.
  if (status.kind === 'idle' || status.kind === 'waiting') return null;

  if (status.kind === 'held') {
    return (
      <Badge size="xs" variant="orange" icon={<IconHand5Finger aria-hidden />} role="status">
        {status.label}
      </Badge>
    );
  }

  if (status.kind === 'busy') {
    return (
      <span role="status" aria-live="polite" className="flex shrink-0 items-center gap-1.5">
        <Spinner size="sm" aria-hidden className="size-3" />
        <Txt as="span" variant="meta" tone="muted">
          {status.label}
        </Txt>
      </span>
    );
  }

  const hasTooltip = compact || status.detail !== undefined;
  const message = (
    <span
      role="alert"
      className={cn('flex w-full min-w-0 gap-1.5', compact ? 'items-center' : 'items-start', hasTooltip && 'relative')}
    >
      <IconExclamationTriangle
        aria-hidden
        tone="destructive"
        className={cn('size-icon-xs shrink-0', !compact && 'mt-0.5')}
      />
      <Txt
        as="span"
        variant="meta"
        tone="destructive"
        truncate={compact}
        wrap={compact ? undefined : 'anywhere'}
        className="min-w-0"
      >
        {status.label}
      </Txt>
    </span>
  );

  if (!hasTooltip) return message;
  // Raw failure text stays one hover away instead of costing a row.
  return (
    <Tooltip>
      {/* Focusable for keyboard users; a dotted underline when the tooltip holds more than the label. */}
      <TooltipTrigger render={message} focusable term={status.detail !== undefined} />
      <TooltipContent side="top" className="max-w-80">
        {compact && <span className="block wrap-anywhere">{status.label}</span>}
        {status.detail !== undefined && (
          <span className={cn('block wrap-anywhere whitespace-pre-wrap', compact && 'mt-1 opacity-80')}>
            {status.detail}
          </span>
        )}
      </TooltipContent>
    </Tooltip>
  );
}

/** A label's dot when the source gives it no colour of its own: the badge hue its name suggests. */
function labelDotColor(label: string): string {
  const normalized = label.toLowerCase();
  if (normalized.includes('bug') || normalized.includes('error')) return 'var(--badge-red-indicator)';
  if (normalized.includes('approval') || normalized.includes('priority')) return 'var(--badge-amber-indicator)';
  if (normalized.includes('triage') || normalized.includes('ready')) return 'var(--badge-green-indicator)';
  if (normalized.includes('cli') || normalized.includes('linear')) return 'var(--badge-blue-indicator)';
  if (normalized.includes('work') || normalized.includes('trio')) return 'var(--badge-amber-indicator)';
  return 'var(--muted-foreground)';
}

/** A card's labels as dots and names; `colors` overrides a label's dot. */
export function MetadataLabels({
  labels,
  colors = {},
  className,
}: {
  labels: readonly string[];
  colors?: Record<string, string>;
  className?: string;
}): ReactNode {
  if (labels.length === 0) return null;
  return (
    <ScrollArea orientation="horizontal" revealScrollbarOnHover={false} aria-label="Labels" className={className}>
      <div className="flex items-center gap-1.5">
        {labels.map(label => (
          <Badge
            key={label}
            size="sm"
            emphasis="outline"
            shape="pill"
            indicator="dot"
            dotColor={colors[label] ?? labelDotColor(label)}
            title={label}
            className="max-w-40"
          >
            <span className="truncate">{label}</span>
          </Badge>
        ))}
      </div>
    </ScrollArea>
  );
}
