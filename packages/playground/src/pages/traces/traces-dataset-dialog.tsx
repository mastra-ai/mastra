import { CreateDatasetDialog } from '@mastra/playground-ui/domains/datasets/components/create-dataset-dialog';
import { TraceDatasetItemDialog } from '@mastra/playground-ui/domains/observability/components/trace-dataset-item-dialog';
import { useTraceAsItemData } from '@mastra/playground-ui/domains/observability/hooks/use-trace-as-item-data';
import { useTracesExplorerPanel } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useDatasetMutations } from '@mastra/react/hooks/datasets';

/** Saves the open trace as a dataset item: the trace loads once the dialog is asked for, which opens once it has. */
export function TracesDatasetDialog() {
  const { datasetDialog } = useTracesExplorerPanel();
  const { isOpen, traceId, rootSpanId, onClose } = datasetDialog;
  const data = useTraceAsItemData({ traceId, rootSpanId, enabled: isOpen });
  const { createDataset } = useDatasetMutations();

  return (
    <TraceDatasetItemDialog
      rootSpan={data.rootSpan}
      trajectory={data.trajectory}
      traceId={traceId}
      isOpen={isOpen && !data.isLoading}
      onClose={onClose}
      renderCreateDatasetDialog={props => (
        <CreateDatasetDialog {...props} onCreate={name => createDataset.mutateAsync({ name })} />
      )}
    />
  );
}
