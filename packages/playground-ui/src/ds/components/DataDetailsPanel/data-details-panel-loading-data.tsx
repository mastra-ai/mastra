import { DataPanelLoadingData } from '@/ds/components/DataPanel/data-panel-loading-data';
import type { DataPanelLoadingDataProps } from '@/ds/components/DataPanel/data-panel-loading-data';

/** @deprecated Use `DataPanel.LoadingData`. Kept with its old "Loading..." caption for existing callers. */
export function DataDetailsPanelLoadingData({ children }: DataPanelLoadingDataProps) {
  return <DataPanelLoadingData>{children ?? 'Loading...'}</DataPanelLoadingData>;
}
