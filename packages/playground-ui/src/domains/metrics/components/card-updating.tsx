import type { ReactNode } from 'react';
import { CardUpdatingContext } from './card-updating-context';

export type CardUpdatingProps = {
  /** The host is loading newer figures over the ones shown, e.g. a query's `isPlaceholderData`. */
  updating: boolean;
  children: ReactNode;
};

/**
 * Wrap a loaded `ChartCard` or `KpiCard` in it: while `updating`, their figures stay on screen,
 * dimmed, and the card is marked busy. It stays mounted either way, so the card keeps its own state
 * (a list's "Show more", a table's page) when an update starts and ends.
 */
export function CardUpdating({ updating, children }: CardUpdatingProps) {
  return <CardUpdatingContext value={updating}>{children}</CardUpdatingContext>;
}
