import { EmptyState } from '@/ds/components/EmptyState';

/** The search is open but nothing is typed yet. */
export function WorkspaceSearchPrompt() {
  return <EmptyState titleSlot="Search files and skills" descriptionSlot="Type to find matching content." />;
}
