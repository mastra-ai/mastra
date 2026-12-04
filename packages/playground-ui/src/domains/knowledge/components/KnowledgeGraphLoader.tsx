import { KnowledgePageExplorerSkeleton } from './KnowledgePageExplorerSkeleton';

/** @deprecated Use `KnowledgePageExplorerSkeleton`, the explorer's own loading state. */
export function KnowledgeGraphLoader({ className }: { className?: string }) {
  return <KnowledgePageExplorerSkeleton className={className} />;
}
