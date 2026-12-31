import { DatasetSaveProvider } from '@mastra/playground-ui/domains/chat';
import type { DatasetSavePick } from '@mastra/playground-ui/domains/chat';
import { SaveAsDatasetItemDialog } from '@mastra/playground-ui/domains/datasets';
import { toast } from '@mastra/playground-ui/utils/toast';
import { useMastraClient } from '@mastra/react';
import { useAllDatasets, useDatasetMutations } from '@mastra/react/hooks/datasets';
import type { ReactNode } from 'react';

export interface StudioDatasetSaveProviderProps {
  threadId: string;
  agentId: string;
  /** Saved with each item, when the user set one for the agent. */
  requestContext?: Record<string, unknown>;
  children: ReactNode;
}

/** A save dialog's dataset field, over every dataset Studio lists. */
function StudioDatasetSavePicker({ datasetId, onDatasetIdChange }: DatasetSavePick) {
  const datasets = useAllDatasets();
  if (datasets.isPending) return <SaveAsDatasetItemDialog.DatasetPickerSkeleton />;
  if (datasets.error && !datasets.data) {
    return <SaveAsDatasetItemDialog.DatasetPickerError onRetry={() => void datasets.refetch()} />;
  }
  if (!datasets.data) return null;
  // A later page that failed leaves the loaded datasets pickable, with a retry for the others.
  return (
    <>
      <SaveAsDatasetItemDialog.DatasetPicker
        datasets={datasets.data}
        value={datasetId}
        onValueChange={onDatasetIdChange}
      />
      {datasets.error && <SaveAsDatasetItemDialog.DatasetPickerIncomplete onRetry={() => void datasets.refetch()} />}
    </>
  );
}

/**
 * Studio's dataset save for the agent test chat: it lists the datasets each save dialog picks from, adds the
 * item through the Mastra client, and loads the thread for "Save full conversation to dataset".
 */
export function StudioDatasetSaveProvider({
  threadId,
  agentId,
  requestContext,
  children,
}: StudioDatasetSaveProviderProps) {
  const client = useMastraClient();
  // Read while rendering, so the provider renders again when the list arrives.
  const { data: datasets } = useAllDatasets();
  const { addItem } = useDatasetMutations();
  const listedDataset = (datasetId: string) => datasets?.find(dataset => dataset.id === datasetId);

  return (
    <DatasetSaveProvider
      renderPicker={pick => <StudioDatasetSavePicker {...pick} />}
      isListedDataset={datasetId => listedDataset(datasetId) !== undefined}
      onSaveItem={async (datasetId, item) => {
        await addItem.mutateAsync({ datasetId, ...item, requestContext });
        toast.success(`Item saved to "${listedDataset(datasetId)?.name ?? datasetId}"`);
      }}
      onLoadConversation={async () => {
        const { messages } = await client.listThreadMessages(threadId, { agentId });
        return messages;
      }}
    >
      {children}
    </DatasetSaveProvider>
  );
}
