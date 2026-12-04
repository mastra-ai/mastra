import type { DatasetRecord } from '@mastra/client-js';
import { SessionExpired } from '@mastra/playground-ui/domains/auth/components/session-expired';
import { DatasetPageError, EditDatasetForm, EditDatasetPageLayout } from '@mastra/playground-ui/domains/datasets';
import { useDataset, useDatasetMutations } from '@mastra/react/hooks/datasets';
import { useNavigate, useParams } from 'react-router';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import {
  EditDatasetSchemasField,
  EditDatasetScorersField,
} from '@/domains/datasets/components/edit-dataset/edit-dataset-fields';
import { datasetCrumb, navCrumb } from '@/domains/navigation/crumbs';

const crumbs = [navCrumb('/datasets'), datasetCrumb, { id: 'edit-dataset', label: 'Edit dataset' }];

function EditDatasetFormSection({ dataset, onDone }: { dataset: DatasetRecord; onDone: () => void }) {
  const { updateDataset } = useDatasetMutations();
  return (
    <EditDatasetForm
      dataset={dataset}
      onSave={async changes => {
        await updateDataset.mutateAsync({ datasetId: dataset.id, ...changes });
      }}
      onDone={onDone}
    >
      <EditDatasetScorersField />
      <EditDatasetSchemasField />
    </EditDatasetForm>
  );
}

/** Loads the dataset and picks what the edit page shows for each state. */
function EditDatasetRoute({ datasetId }: { datasetId: string }) {
  const navigate = useNavigate();
  const { data: dataset, isPending, error } = useDataset({ datasetId });
  const breadcrumbs = <PageBreadcrumbs crumbs={crumbs} />;

  if (isPending) {
    return (
      <EditDatasetPageLayout breadcrumbs={breadcrumbs} name={<EditDatasetPageLayout.NameSkeleton />}>
        <EditDatasetPageLayout.FormSkeleton />
      </EditDatasetPageLayout>
    );
  }
  if (error && !dataset) {
    return (
      <EditDatasetPageLayout breadcrumbs={breadcrumbs} name={datasetId}>
        <DatasetPageError
          error={error}
          datasetId={datasetId}
          datasetsHref="/datasets"
          sessionExpired={<SessionExpired />}
        />
      </EditDatasetPageLayout>
    );
  }
  if (!dataset) return null;
  return (
    <EditDatasetPageLayout breadcrumbs={breadcrumbs} name={dataset.name}>
      <EditDatasetFormSection dataset={dataset} onDone={() => void navigate(`/datasets/${datasetId}`)} />
    </EditDatasetPageLayout>
  );
}

function EditDatasetPage() {
  const { datasetId } = useParams<{ datasetId: string }>();
  if (!datasetId) return null;
  return <EditDatasetRoute datasetId={datasetId} />;
}

export { EditDatasetPage };
export default EditDatasetPage;
