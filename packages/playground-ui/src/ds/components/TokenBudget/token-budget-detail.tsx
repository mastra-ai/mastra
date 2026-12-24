import type { ReactNode } from 'react';

import { formatCompactTokens } from './format-tokens';
import { toneClass } from './tones';
import type { TokenBudgetTone } from './tones';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/lib/utils';

import './token-budget.css';

export interface TokenBudgetDetailProps {
  /** Short name of the budget, e.g. "Messages". */
  label: string;
  tokens: number;
  threshold: number;
  /** What filling it up sets off, in a few words. */
  description?: string;
  tone?: TokenBudgetTone;
  /** Sits before the label in the budget's own color, tying the row to its ring. */
  icon?: ReactNode;
}

/** A budget in full: how far it has filled, and what reaching the threshold sets off. */
export function TokenBudgetDetail({
  label,
  tokens,
  threshold,
  description,
  tone = 'messages',
  icon,
}: TokenBudgetDetailProps) {
  const used = threshold > 0 ? Math.min(100, (tokens / threshold) * 100) : 0;

  return (
    <div className={cn('flex flex-col gap-1.5', toneClass[tone])}>
      <div className="flex items-center justify-between gap-3">
        <span className="inline-flex items-center gap-1.5">
          {icon && (
            <span aria-hidden className="[&_svg]:size-icon-sm">
              {icon}
            </span>
          )}
          <Txt as="span" variant="meta" tone="ink">
            {label}
          </Txt>
        </span>
        <Txt as="span" variant="meta" tone="muted" className="tabular-nums">
          {formatCompactTokens(tokens)}
          <span className="text-subtle-foreground">/{formatCompactTokens(threshold)}k</span>
        </Txt>
      </div>
      <div className="flex h-1.5 overflow-hidden rounded-full bg-current/15">
        <div className="bg-current" style={{ width: `${used}%` }} />
      </div>
      {description && (
        <Txt variant="meta" tone="faint">
          {description}
        </Txt>
      )}
    </div>
  );
}
