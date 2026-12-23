import type { TraceColumnPreferences } from '../../trace-list-columns';
import { useTraceColumnsMenu } from './trace-columns-menu-context';
import { DropdownMenu } from '@/ds/components/DropdownMenu';

/** "Reset to defaults": hands the host the list's default selection. */
export function TraceColumnsMenuReset({ defaults }: { defaults: TraceColumnPreferences }) {
  const { onChange } = useTraceColumnsMenu();
  return (
    <>
      <DropdownMenu.Separator />
      <DropdownMenu.Item onSelect={() => onChange(defaults)}>Reset to defaults</DropdownMenu.Item>
    </>
  );
}
