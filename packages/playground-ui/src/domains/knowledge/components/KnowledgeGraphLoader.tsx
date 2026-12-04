import { KnowledgePageExplorerSkeleton } from './KnowledgePageExplorerSkeleton';

/** @deprecated Use `KnowledgePageExplorerSkeleton`, the explorer's own loading state. */
export function KnowledgeGraphLoader(_props: { className?: string }) {
  return <KnowledgePageExplorerSkeleton />;
}
