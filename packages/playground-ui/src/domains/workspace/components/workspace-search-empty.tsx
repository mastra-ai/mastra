import { EmptyState } from '@/ds/components/EmptyState';

/** Nothing matched the query. */
export function WorkspaceSearchEmpty() {
  return <EmptyState titleSlot="No results" />;
}
