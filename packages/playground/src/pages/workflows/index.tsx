import { ActionRow } from '@mastra/playground-ui/components/ActionRow';
import { Button } from '@mastra/playground-ui/components/Button';
import { SearchInput, listSearchProps } from '@mastra/playground-ui/components/SearchInput';
import { NoWorkflowsInfo } from '@mastra/playground-ui/domains/workflows/components/workflows-list/no-workflows-info';
import { WorkflowsList } from '@mastra/playground-ui/domains/workflows/components/workflows-list/workflows-list';
import type { WorkflowsSort } from '@mastra/playground-ui/domains/workflows/components/workflows-list/workflows-sort';
import { IconCalendarClock4 } from '@mastra/playground-ui/icons/central/IconCalendarClock4';
import { is401UnauthorizedError, is403ForbiddenError } from '@mastra/playground-ui/utils/errors';
import { useWorkflows, useWorkflowsRunCounts } from '@mastra/react/hooks/workflows';
import { useState } from 'react';
import { Link } from 'react-router';
import { StudioLoadErrorState } from '@/domains/auth/components/studio-load-error-state';
import { WorkflowsPageLayout } from '@/domains/workflows/workflows-page-layout';

/** An ended session or a revoked permission hides even the workflows already loaded: the person must act on it. */
const hidesLoadedWorkflows = (error: Error) => is401UnauthorizedError(error) || is403ForbiddenError(error);

/** The workflows page: it loads the workflows and their run counts, and picks what the layout shows for each state. */
export default function Workflows() {
  const { data: workflows, isPending, error, refetch, isRefetching } = useWorkflows();
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<WorkflowsSort>();
  // Any other failed reload keeps the workflows it already has.
  const failure = error && (!workflows || hidesLoadedWorkflows(error)) ? error : undefined;
  const hasNoWorkflows = workflows !== undefined && Object.keys(workflows).length === 0;
  // Asked for with the workflows rather than after them, and polled only while there is a list to count for.
  const runCounts = useWorkflowsRunCounts({ queryOptions: { enabled: !failure && !hasNoWorkflows } });

  const actionRow = (
    <ActionRow>
      <ActionRow.Start>
        <div className="max-w-120 flex-1">
          <SearchInput
            {...listSearchProps}
            onValueChange={setSearch}
            label="Search workflows"
            placeholder="Search by name or description"
          />
        </div>
      </ActionRow.Start>
      <ActionRow.End>
        <Button render={<Link to="/workflows/schedules" />} variant="primary" icon={<IconCalendarClock4 />}>
          Schedules
        </Button>
      </ActionRow.End>
    </ActionRow>
  );

  if (isPending) {
    return (
      <WorkflowsPageLayout actionRow={actionRow}>
        <WorkflowsList.Skeleton />
      </WorkflowsPageLayout>
    );
  }
  if (failure) {
    return (
      <WorkflowsPageLayout>
        <StudioLoadErrorState
          title="Failed to load workflows"
          error={failure}
          resource="workflows"
          onRetry={() => void refetch()}
          retrying={isRefetching}
        />
      </WorkflowsPageLayout>
    );
  }
  if (!workflows || hasNoWorkflows) {
    return (
      <WorkflowsPageLayout>
        <NoWorkflowsInfo />
      </WorkflowsPageLayout>
    );
  }

  return (
    <WorkflowsPageLayout actionRow={actionRow}>
      <WorkflowsList
        workflows={workflows}
        runCounts={runCounts}
        search={search}
        sort={sort}
        onSortChange={(direction, key) => setSort({ key, direction })}
      >
        <WorkflowsList.Header />
        <WorkflowsList.Rows />
        <WorkflowsList.NoMatch />
      </WorkflowsList>
    </WorkflowsPageLayout>
  );
}
