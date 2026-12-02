import {
  DatasetItemFieldsRoot,
  DatasetItemGroundTruthField,
  DatasetItemInputField,
  DatasetItemMetadataField,
  DatasetItemRequestContextField,
  DatasetItemToolMocksField,
  DatasetItemTrajectoryField,
} from './dataset-item-fields';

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
