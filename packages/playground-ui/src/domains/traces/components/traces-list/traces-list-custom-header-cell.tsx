import { TRACE_CUSTOM_COLUMN_LABELS } from '../../trace-list-columns';
import type { TraceCustomColumn } from '../../trace-list-columns';
import { useTracesListContext } from './traces-list-context';
import { useTracesListHeader } from './traces-list-header-context';
import { distinctCustomColumnValues } from './traces-list-helpers';
import { TracesDataList } from '@/ds/components/DataList';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { Txt } from '@/ds/components/Txt/Txt';
import { IconFilter2 } from '@/ds/icons/central/IconFilter2';
import { focusRing } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

/** A custom column's header: with an `is <value>` filter for each value listed, when the header filters. */
export function TracesListCustomHeaderCell({ field }: { field: TraceCustomColumn }) {
  const { rows } = useTracesListContext();
  const { onFilterByField } = useTracesListHeader();
  const label = TRACE_CUSTOM_COLUMN_LABELS[field];
  const filterValues = onFilterByField ? distinctCustomColumnValues(rows, field) : [];
  if (!onFilterByField || filterValues.length === 0) return <TracesDataList.TopCell>{label}</TracesDataList.TopCell>;
  return (
    <TracesDataList.TopCell className="overflow-visible">
      <DropdownMenu>
        <DropdownMenu.Trigger
          render={
            <button
              type="button"
              className={cn('flex min-w-0 items-center gap-1 rounded-sm hover:text-foreground', focusRing)}
            >
              <span className="min-w-0 truncate">{label}</span>
              <IconFilter2 aria-hidden className="size-[1.2em] shrink-0" />
            </button>
          }
        />
        <DropdownMenu.Content align="start">
          <DropdownMenu.Label>Filter by value</DropdownMenu.Label>
          {filterValues.map(value => (
            <DropdownMenu.Item key={value} onSelect={() => onFilterByField(field, value)}>
              <Txt as="span" variant="body-sm" font="mono" className="min-w-0 truncate">
                {value}
              </Txt>
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu>
    </TracesDataList.TopCell>
  );
}
