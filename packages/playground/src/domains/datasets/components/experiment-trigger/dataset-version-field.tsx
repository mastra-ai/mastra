import { Field, FieldLabel } from '@mastra/playground-ui/components/Field';
import {
  DatasetVersions,
  DatasetVersionsError,
  DatasetVersionsSkeleton,
  useAllDatasetVersions,
} from '@mastra/playground-ui/domains/datasets';
import { useDataset } from '@mastra/react/hooks/datasets';
import type { FieldPopupContainer } from './experiment-trigger-options';

/** Versions are numbered from 1, so a current version above 1 means there are older ones to pick. */
function hasVersionsToPick(currentVersion: number | undefined, pinnedVersion: number | undefined) {
  if (pinnedVersion !== undefined) return true;
  return (currentVersion ?? 1) > 1;
}

export interface DatasetVersionFieldProps {
  datasetId: string;
  version?: number;
  onVersionChange: (version: number | undefined) => void;
  container: FieldPopupContainer;
}

/** The version picker of the field: it loads the dataset's versions and picks the picker's state. */
function VersionPicker({ datasetId, version, onVersionChange, container }: DatasetVersionFieldProps) {
  const { data, isLoading, error } = useAllDatasetVersions({ datasetId });

  if (isLoading) return <DatasetVersionsSkeleton container={container} />;
  if (error) return <DatasetVersionsError container={container} />;
  if (!data) return null;
  return <DatasetVersions versions={data} value={version} onValueChange={onVersionChange} container={container} />;
}

/** Pins the dataset version to run on. Only offered once the dataset has older versions. */
export function DatasetVersionField(props: DatasetVersionFieldProps) {
  const { data: dataset } = useDataset({
    datasetId: props.datasetId,
    queryOptions: { enabled: Boolean(props.datasetId) },
  });
  if (!hasVersionsToPick(dataset?.version, props.version)) return null;

  return (
    <Field>
      <FieldLabel>Dataset version</FieldLabel>
      <VersionPicker {...props} />
    </Field>
  );
}
