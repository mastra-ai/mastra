import {
  DatasetItemPanelError,
  DatasetItemPanelItem,
  DatasetItemPanelLoading,
  DatasetItemPanelNotFound,
  DatasetItemPanelRoot,
} from './dataset-item-panel-parts';

/**
 * A dataset item's panel as a compound component that never fetches.
 *
 * @example
 * <DatasetItemPanel itemId={itemId} onClose={close}>
 *   <ItemBody /> // the host's component: `DatasetItemPanel.Item`, `.Loading`, `.Error` or `.NotFound`
 * </DatasetItemPanel>
 */
export const DatasetItemPanel = Object.assign(DatasetItemPanelRoot, {
  Item: DatasetItemPanelItem,
  Loading: DatasetItemPanelLoading,
  NotFound: DatasetItemPanelNotFound,
  Error: DatasetItemPanelError,
});
export type { DatasetItemPanelProps, DatasetItemPanelItemProps } from './dataset-item-panel-parts';
