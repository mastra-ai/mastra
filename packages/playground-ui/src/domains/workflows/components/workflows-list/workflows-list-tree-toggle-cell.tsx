import { useWorkflowsList } from './workflows-list-context';
import type { WorkflowTreeRow } from '@/domains/workflows/utils/nested-workflows';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { quietTextHover } from '@/ds/primitives/typography';
import { cn } from '@/utils/cn';

/**
 * Fixed-width expander cell at the start of every row. Only the button lives here — OUTSIDE the row link, so the
 * toggle is never an interactive element nested inside the anchor — while the tree lines stay in the Name cell. The
 * cell's content is identical in size on every row, so expanding a deep tree never widens the column and shifts the
 * table.
 */
export function WorkflowsListTreeToggleCell({ row }: { row: WorkflowTreeRow }) {
  const { isExpanded, toggleExpanded } = useWorkflowsList();
  const hasToggle = row.kind === 'workflow' && row.nestedIds.length > 0;
  const workflowName = row.kind === 'workflow' ? row.workflow.name : row.stepId;
  const expanded = isExpanded(row.pathKey);

  return (
    <div className="flex items-center pl-3">
      {hasToggle ? (
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={`${expanded ? 'Collapse' : 'Expand'} nested workflows of ${workflowName}`}
          className={cn(
            quietTextHover,
            "relative grid size-5 shrink-0 place-items-center before:absolute before:-inset-1.5 before:content-['']",
          )}
          onClick={event => {
            event.stopPropagation();
            toggleExpanded(row.pathKey);
          }}
        >
          <DisclosureChevron direction="right" className="size-4" />
        </button>
      ) : (
        <span className="size-5 shrink-0" aria-hidden />
      )}
    </div>
  );
}
