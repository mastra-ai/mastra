import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { SearchInput, listSearchProps } from '@mastra/playground-ui/components/SearchInput';
import { SchedulesList, SchedulesListSkeleton } from '@mastra/playground-ui/domains/schedules';
import type { SchedulesSort } from '@mastra/playground-ui/domains/schedules';
import { useSchedules } from '@mastra/react/hooks/schedules';
import { useState } from 'react';

export function SchedulesPage({ workflowId }: { workflowId?: string } = {}) {
  const { data: schedules, isLoading, error } = useSchedules(workflowId ? { workflowId } : {});
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<SchedulesSort>();

  if (error) {
    return <EmptyState tone="error" titleSlot="Failed to load schedules" descriptionSlot={error.message} />;
  }

  return (
    <div className="grid h-full grid-rows-[auto_1fr] gap-4 overflow-hidden">
      <div className="max-w-120">
        <SearchInput
          {...listSearchProps}
          onValueChange={setSearch}
          label="Search schedules"
          placeholder="Search by id or workflow"
        />
      </div>
      <div className="overflow-y-auto">
        {isLoading ? (
          <SchedulesListSkeleton />
        ) : (
          <SchedulesList
            schedules={schedules ?? []}
            search={search}
            sort={sort}
            onSortChange={(direction, key) => setSort({ key, direction })}
          />
        )}
      </div>
    </div>
  );
}
