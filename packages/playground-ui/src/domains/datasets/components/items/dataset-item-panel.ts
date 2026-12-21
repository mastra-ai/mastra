import { DatasetItemPanelError } from './dataset-item-panel-error';
import { DatasetItemPanelItem } from './dataset-item-panel-item';
import { DatasetItemPanelLoading } from './dataset-item-panel-loading';
import { DatasetItemPanelNotFound } from './dataset-item-panel-not-found';
import { DatasetItemPanelRoot } from './dataset-item-panel-root';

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
export type { DatasetItemPanelProps } from './dataset-item-panel-context';
export type { DatasetItemPanelItemProps } from './dataset-item-panel-item';
