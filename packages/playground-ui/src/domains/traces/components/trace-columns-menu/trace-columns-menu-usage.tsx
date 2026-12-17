import { TRACE_USAGE_COLUMNS, toggleTraceColumn } from '../../trace-list-columns';
import { COLUMN_LABELS } from './column-labels';
import { useTraceColumnsMenu } from './trace-columns-menu-context';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { Txt } from '@/ds/components/Txt';

/** The usage columns (tokens and cost), disabled with the reason when the store can't fill them. */
export function TraceColumnsMenuUsage({ disabledReason }: { disabledReason?: string }) {
  const { value, onChange } = useTraceColumnsMenu();
  return (
    <>
      <DropdownMenu.Separator />
      <DropdownMenu.Label>Usage columns</DropdownMenu.Label>
      {TRACE_USAGE_COLUMNS.map(column => (
        <DropdownMenu.CheckboxItem
          key={column}
          checked={value.visibleColumns.includes(column)}
          disabled={Boolean(disabledReason)}
          onCheckedChange={() => onChange(toggleTraceColumn(value, column))}
        >
          {COLUMN_LABELS[column]}
        </DropdownMenu.CheckboxItem>
      ))}
      {disabledReason && (
        <div className="px-2 py-1">
          <Txt variant="meta" tone="faint" role="note">
            {disabledReason}
          </Txt>
        </div>
      )}
    </>
  );
}
