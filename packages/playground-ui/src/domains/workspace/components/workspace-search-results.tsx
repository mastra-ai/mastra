import type { WorkspaceSearchHit } from '@mastra/react/hooks/workspace';
import { useWorkspaceContext } from './use-workspace-context';
import { Txt } from '@/ds/components/Txt';
import { FileIcon, Icon, SkillIcon } from '@/ds/icons';
import { cn } from '@/lib/utils';

export interface WorkspaceSearchResultsProps {
  /** The files and skills matching the query, best first, as the host searched them. */
  hits: WorkspaceSearchHit[];
}

/** The hits for the query. Clicking one opens it. */
export function WorkspaceSearchResults({ hits }: WorkspaceSearchResultsProps) {
  const { activeFilePath, setActiveFilePath } = useWorkspaceContext();
  return (
    <ul aria-label="Search results" className="flex flex-col py-1">
      {hits.map(hit => (
        <li key={hit.path}>
          <button
            type="button"
            title={hit.path}
            onClick={() => setActiveFilePath(hit.path)}
            className={cn(
              'text-foreground',
              'flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left hover:bg-fill-subtle',
              activeFilePath === hit.path && 'bg-fill',
            )}
          >
            <Icon size="sm">{hit.kind === 'skill' ? <SkillIcon /> : <FileIcon />}</Icon>
            <Txt as="span" variant="body-sm" truncate>
              {hit.label}
            </Txt>
          </button>
        </li>
      ))}
    </ul>
  );
}
