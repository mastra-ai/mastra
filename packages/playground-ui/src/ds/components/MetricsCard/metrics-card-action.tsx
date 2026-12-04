import * as React from 'react';
import { Button } from '@/ds/components/Button';
import type { ButtonProps } from '@/ds/components/Button';

export type MetricsCardActionProps = Omit<ButtonProps, 'variant' | 'size' | 'tooltip' | 'aria-label'> & {
  /** Names the button, for its tooltip and screen readers ("View in traces", "Pin Agent runs"). */
  label: string;
  /**
   * The tooltip, when it should say less than `label`: the card's title sits beside the button, so
   * "Expand" rather than "Expand Agent runs", which a long title would stretch across the page.
   */
  tooltip?: string;
  /** The button's icon. */
  children: React.ReactNode;
};

/**
 * An icon button in a card's `MetricsCard.Actions`. The card is a `group/metrics-card`, so a button
 * that should wait for the card's hover or focus says so with its classes: `className={onCardHover}`.
 * Without them it stays in view, e.g. a pinned widget's unpin button.
 */
export const MetricsCardAction = React.forwardRef<HTMLElement, MetricsCardActionProps>(
  ({ label, tooltip = label, children, ...props }, ref) => (
    <Button ref={ref} variant="ghost" size="icon-sm" tooltip={tooltip} aria-label={label} {...props}>
      {children}
    </Button>
  ),
);
MetricsCardAction.displayName = 'MetricsCardAction';
