import { DatasetItemFieldsRoot } from './dataset-item-fields-root';
import { DatasetItemGroundTruthField } from './dataset-item-ground-truth-field';
import { DatasetItemInputField } from './dataset-item-input-field';
import { DatasetItemMetadataField } from './dataset-item-metadata-field';
import { DatasetItemRequestContextField } from './dataset-item-request-context-field';
import { DatasetItemToolMocksField } from './dataset-item-tool-mocks-field';
import { DatasetItemTrajectoryField } from './dataset-item-trajectory-field';

/**
 * The JSON fields of a dataset item, shared by the add, save-as and edit forms. The root hands each field the
 * error the form or the API gave for it; parse the text with the `parse…Field` helpers of `utils/item-fields`.
 *
 * @example
 * <DatasetItemFields errors={{ form: formError, api: apiErrors }}>
 *   <DatasetItemFields.Input value={draft.input} onChange={edit('input')} />
 *   <DatasetItemFields.GroundTruth value={draft.groundTruth} onChange={edit('groundTruth')} />
 * </DatasetItemFields>
 */
export const DatasetItemFields = Object.assign(DatasetItemFieldsRoot, {
  Input: DatasetItemInputField,
  GroundTruth: DatasetItemGroundTruthField,
  Trajectory: DatasetItemTrajectoryField,
  ToolMocks: DatasetItemToolMocksField,
  RequestContext: DatasetItemRequestContextField,
  Metadata: DatasetItemMetadataField,
});
