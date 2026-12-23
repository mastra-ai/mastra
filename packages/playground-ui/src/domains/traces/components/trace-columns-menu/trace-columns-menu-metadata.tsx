import { removeTraceMetadataColumn } from '../../trace-list-columns';
import { useTraceColumnsMenu } from './trace-columns-menu-context';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';

/**
 * The metadata columns showing, each removed on click, and "Add metadata column" when `canAdd` (the store
 * runs the query API). Renders nothing when there is neither.
 */
export function TraceColumnsMenuMetadata({ canAdd }: { canAdd: boolean }) {
  const { value, onChange, setMetadataDialogOpen } = useTraceColumnsMenu();
  if (!canAdd && value.metadataKeys.length === 0) return null;
  return (
    <>
      <DropdownMenu.Separator />
      <DropdownMenu.Label>Metadata columns</DropdownMenu.Label>
      {value.metadataKeys.map(key => (
        <DropdownMenu.CheckboxItem
          key={key}
          checked
          title={key}
          onCheckedChange={() => onChange(removeTraceMetadataColumn(value, key))}
        >
          {key}
        </DropdownMenu.CheckboxItem>
      ))}
      {canAdd && (
        <DropdownMenu.Item onSelect={() => setMetadataDialogOpen(true)}>
          <IconPlusMedium aria-hidden />
          Add metadata column
        </DropdownMenu.Item>
      )}
    </>
  );
}
