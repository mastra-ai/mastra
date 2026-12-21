import { createContext, useContext } from 'react';
import type { TraceColumnPreferences } from '../../trace-list-columns';

export type TraceColumnsMenuContextValue = {
  /** The active column selection. */
  value: TraceColumnPreferences;
  /** Receives the whole next selection on every change. */
  onChange: (next: TraceColumnPreferences) => void;
  /** Whether the "Add metadata column" dialog is open; it lives outside the menu, which closes on select. */
  isMetadataDialogOpen: boolean;
  setMetadataDialogOpen: (open: boolean) => void;
};

export const TraceColumnsMenuContext = createContext<TraceColumnsMenuContextValue | undefined>(undefined);

export function useTraceColumnsMenu(): TraceColumnsMenuContextValue {
  const context = useContext(TraceColumnsMenuContext);
  if (!context) throw new Error('TraceColumnsMenu parts must be rendered inside <TraceColumnsMenu>.');
  return context;
}
