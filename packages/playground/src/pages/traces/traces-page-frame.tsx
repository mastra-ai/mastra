import { TracesExplorer } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import type { ReactNode } from 'react';

/**
 * Scoped instances render inside another page (e.g. the agent Traces tab) whose header has no breadcrumbs or
 * view switch, so they bring the page frame; /traces gets its header from the shared observability layout.
 */
export function TracesPageFrame({ isScoped, children }: { isScoped: boolean; children: ReactNode }) {
  if (isScoped) return <TracesExplorer.Layout>{children}</TracesExplorer.Layout>;
  return children;
}
