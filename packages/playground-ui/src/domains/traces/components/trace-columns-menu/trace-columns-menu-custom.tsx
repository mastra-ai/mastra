import {
  TRACE_CUSTOM_COLUMN_FIELDS,
  TRACE_CUSTOM_COLUMN_LABELS,
  addTraceCustomColumn,
  removeTraceCustomColumn,
} from '../../trace-list-columns';
import { useTraceColumnsMenu } from './trace-columns-menu-context';
import { DropdownMenu } from '@/ds/components/DropdownMenu';

/** The trace properties that can be pinned as columns. */
export function TraceColumnsMenuCustom() {
  const { value, onChange } = useTraceColumnsMenu();
  return (
    <>
      <DropdownMenu.Separator />
      <DropdownMenu.Label>Custom columns</DropdownMenu.Label>
      {TRACE_CUSTOM_COLUMN_FIELDS.map(field => {
        const isVisible = value.customColumns.includes(field);
        return (
          <DropdownMenu.CheckboxItem
            key={field}
            checked={isVisible}
            onCheckedChange={() =>
              onChange(isVisible ? removeTraceCustomColumn(value, field) : addTraceCustomColumn(value, field))
            }
          >
            {TRACE_CUSTOM_COLUMN_LABELS[field]}
          </DropdownMenu.CheckboxItem>
        );
      })}
    </>
  );
}
