import { DatasetSaveProvider } from '@mastra/playground-ui/domains/chat';
import { SaveAsDatasetItemDialog } from '@mastra/playground-ui/domains/datasets';
import { toast } from '@mastra/playground-ui/utils/toast';
import { useMastraClient } from '@mastra/react';
import { useDatasetMutations, useDatasets } from '@mastra/react/hooks/datasets';
import { useState } from 'react';
import type { ReactNode } from 'react';

export interface StudioDatasetSaveProviderProps {
  threadId: string;
  agentId: string;
  /** Saved with each item, when the user set one for the agent. */
  requestContext?: Record<string, unknown>;
  children: ReactNode;
}

/**
 * Studio's dataset save for the agent test chat: it lists the datasets to pick from, keeps the pick, adds the
 * item through the Mastra client, and loads the thread for "Save full conversation to dataset".
 */
export function StudioDatasetSaveProvider({
  threadId,
  agentId,
  requestContext,
  children,
}: StudioDatasetSaveProviderProps) {
  const client = useMastraClient();
  const datasets = useDatasets();
  const { addItem } = useDatasetMutations();
  const [pickedDatasetId, setPickedDatasetId] = useState('');
  // Only a listed dataset is a destination: a pick that left the list waits for the user to pick again.
  const pickedDataset = datasets.data?.datasets.find(dataset => dataset.id === pickedDatasetId);

  const picker = (() => {
    if (datasets.isPending) return <SaveAsDatasetItemDialog.DatasetPickerSkeleton />;
    if (datasets.error && !datasets.data) {
      return <SaveAsDatasetItemDialog.DatasetPickerError onRetry={() => void datasets.refetch()} />;
    }
    if (!datasets.data) return null;
    return (
      <SaveAsDatasetItemDialog.DatasetPicker
        datasets={datasets.data.datasets}
        value={pickedDatasetId}
        onValueChange={setPickedDatasetId}
      />
    );
  })();

  return (
    <DatasetSaveProvider
      picker={picker}
      datasetId={pickedDataset?.id}
      onSaveItem={async (datasetId, item) => {
        await addItem.mutateAsync({ datasetId, ...item, requestContext });
        toast.success(`Item saved to "${pickedDataset?.name ?? datasetId}"`);
        setPickedDatasetId('');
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
