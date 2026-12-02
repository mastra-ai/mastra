import { CreateDatasetDialog } from '@mastra/playground-ui/domains/datasets/components/create-dataset-dialog';
import { traceAsDatasetItemValues } from '@mastra/playground-ui/domains/observability/components/trace-as-dataset-item';
import { useTraceAsItemData } from '@mastra/playground-ui/domains/observability/hooks/use-trace-as-item-data';
import { useTracesExplorerPanel } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useDatasetMutations } from '@mastra/react/hooks/datasets';
import { StudioAddDatasetItemDialog } from '@/domains/datasets/components/add-dataset-item/studio-add-dataset-item-dialog';

/** Saves the open trace as a dataset item: the trace loads once the dialog is asked for, which opens once it has. */
export function TracesDatasetDialog() {
  const { datasetDialog } = useTracesExplorerPanel();
  const { isOpen, traceId, rootSpanId, onClose } = datasetDialog;
  const data = useTraceAsItemData({ traceId, rootSpanId, enabled: isOpen });
  const { createDataset } = useDatasetMutations();
  const { initialValues, source } = traceAsDatasetItemValues({
    traceId,
    rootSpan: data.rootSpan,
    trajectory: data.trajectory,
  });

  return (
    <StudioAddDatasetItemDialog
      {...initialValues}
      source={source}
      open={isOpen && !data.isLoading}
      onOpenChange={open => {
        if (!open) onClose();
      }}
      renderCreateDatasetDialog={props => (
        <CreateDatasetDialog {...props} onCreate={name => createDataset.mutateAsync({ name })} />
      )}
    />
  );
}
