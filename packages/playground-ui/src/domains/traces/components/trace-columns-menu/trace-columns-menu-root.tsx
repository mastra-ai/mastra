import { useState } from 'react';
import type { ReactNode } from 'react';
import type { TraceColumnPreferences } from '../../trace-list-columns';
import { TraceColumnsMenuContext } from './trace-columns-menu-context';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { IconColumns3 } from '@/ds/icons/central/IconColumns3';

export type TraceColumnsMenuProps = {
  /** The active column selection. The host owns it (and its persistence). */
  value: TraceColumnPreferences;
  /** Receives the whole next selection on every change. */
  onChange: (next: TraceColumnPreferences) => void;
  /** Next to the menu: `TraceColumnsMenu.MetadataDialog` when metadata columns can be added. */
  dialog?: ReactNode;
  /** The menu's sections, in order: `Standard`, `Usage`, `Custom`, `Metadata`, `Reset`. */
  children: ReactNode;
};

/** The "Columns" button and its menu, over the host's column selection. */
export function TraceColumnsMenuRoot({ value, onChange, dialog, children }: TraceColumnsMenuProps) {
  const [isMetadataDialogOpen, setMetadataDialogOpen] = useState(false);
  return (
    <TraceColumnsMenuContext.Provider value={{ value, onChange, isMetadataDialogOpen, setMetadataDialogOpen }}>
      <DropdownMenu>
        <DropdownMenu.Trigger size="icon-sm" tooltip="Columns">
          <IconColumns3 aria-hidden />
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="start" className="min-w-56">
          {children}
        </DropdownMenu.Content>
      </DropdownMenu>
      {dialog}
    </TraceColumnsMenuContext.Provider>
  );
}
