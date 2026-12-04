import { useRef, useState } from 'react';
import { Badge } from '@/ds/components/Badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import { IconArrowDownRight } from '@/ds/icons/central/IconArrowDownRight';
import { IconArrowUpRight } from '@/ds/icons/central/IconArrowUpRight';

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

// A change that rounds to 0.0% is no change: a neutral badge, no arrow.
const isFlat = (changePct: number) => Math.abs(changePct) < 0.05;

// Green when the value moved the good way, red when it moved the bad way.
function changeVariant(changePct: number, lowerIsBetter?: boolean) {
  if (isFlat(changePct)) return 'neutral';
  const isGood = lowerIsBetter ? changePct < 0 : changePct >= 0;
  return isGood ? 'success' : 'destructive';
}

// Past +1000% a percentage is unreadable, so show how many times bigger the value got instead.
function formatChange(changePct: number) {
  if (isFlat(changePct)) return '0%';
  if (changePct >= 1000) return `×${compact.format(1 + changePct / 100)}`;
  const digits = Math.abs(changePct) < 10 ? 1 : 0;
  return `${changePct > 0 ? '+' : ''}${changePct.toFixed(digits)}%`;
}

/**
 * The change badge beside a `KpiCard` value. The comparison and the previous value show on hover or
 * keyboard focus, and a tap toggles them on touch, which has no hover.
 */
export function KpiCardChange({
  changePct,
  comparison = 'vs prior period',
  previous,
  lowerIsBetter,
}: {
  changePct: number;
  /** Names the window the change compares against, e.g. "vs previous 7d". */
  comparison?: string;
  previous?: string;
  lowerIsBetter?: boolean;
}) {
  const flat = isFlat(changePct);
  const Icon = changePct >= 0 ? IconArrowUpRight : IconArrowDownRight;
  const formattedChange = formatChange(changePct);
  const description = previous ? `${comparison} (${previous})` : comparison;
  const [open, setOpen] = useState(false);
  const tap = useRef<{ wasOpen: boolean }>(undefined);

  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger
        onPointerDown={event => {
          tap.current = event.pointerType === 'touch' ? { wasOpen: open } : undefined;
          if (tap.current) event.preventBaseUIHandler();
        }}
        onClick={event => {
          const touch = tap.current;
          tap.current = undefined;
          if (!touch) return;
          event.preventBaseUIHandler();
          setOpen(!touch.wasOpen);
        }}
        render={<span tabIndex={0} className="inline-flex cursor-default rounded-full select-none" />}
      >
        <Badge
          variant={changeVariant(changePct, lowerIsBetter)}
          emphasis="strong"
          size="xs"
          icon={flat ? undefined : <Icon />}
          aria-hidden="true"
        >
          {formattedChange}
        </Badge>
        <span className="sr-only">{`${formattedChange} ${description}`}</span>
      </TooltipTrigger>
      <TooltipContent>{description}</TooltipContent>
    </Tooltip>
  );
}
