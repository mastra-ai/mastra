import { CreateDatasetDialog } from '@mastra/playground-ui/domains/datasets/components/create-dataset-dialog';
import { TraceDatasetItemDialog } from '@mastra/playground-ui/domains/observability/components/trace-dataset-item-dialog';
import { useTracesExplorerPanel } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useTraceAsItemData } from '@mastra/react/hooks/traces';

/** Saves the open trace as a dataset item: the trace loads once the dialog is asked for, which opens once it has. */
export function TracesDatasetDialog() {
  const { datasetDialog } = useTracesExplorerPanel();
  const { isOpen, traceId, rootSpanId, onClose } = datasetDialog;
  const data = useTraceAsItemData({ traceId, rootSpanId, enabled: isOpen });

  return (
    <TraceDatasetItemDialog
      rootSpan={data.rootSpan}
      trajectory={data.trajectory}
      traceId={traceId}
      isOpen={isOpen && !data.isLoading}
      onClose={onClose}
      renderCreateDatasetDialog={props => <CreateDatasetDialog {...props} />}
    />
  );
}
