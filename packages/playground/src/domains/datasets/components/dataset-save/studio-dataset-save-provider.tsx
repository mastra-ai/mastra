import { DatasetSaveProvider } from '@mastra/playground-ui/domains/chat';
import type { DatasetSaveDialogSlotProps } from '@mastra/playground-ui/domains/chat';
import { useMastraClient } from '@mastra/react';
import { useCallback } from 'react';
import type { ReactNode } from 'react';
import { StudioDatasetSaveDialog } from './studio-dataset-save-dialog';

export interface StudioDatasetSaveProviderProps {
  /** Thread whose stored messages "Save full conversation to dataset" saves. */
  threadId: string;
  /** Agent whose memory stores the thread. */
  agentId: string;
  /** Saved with each item when the chat runs with a request context. */
  requestContext?: Record<string, unknown>;
  children: ReactNode;
}

/** Turns on "Save to dataset" in the chat, saving to the Mastra server's datasets. */
export function StudioDatasetSaveProvider({
  threadId,
  agentId,
  requestContext,
  children,
}: StudioDatasetSaveProviderProps) {
  const client = useMastraClient();

  const loadMessages = useCallback(async () => {
    const { messages } = await client.listThreadMessages(threadId, { agentId });
    return messages;
  }, [client, threadId, agentId]);

  const renderDialog = useCallback(
    (props: DatasetSaveDialogSlotProps) => <StudioDatasetSaveDialog {...props} requestContext={requestContext} />,
    [requestContext],
  );

  return (
    <DatasetSaveProvider loadMessages={loadMessages} renderDialog={renderDialog}>
      {children}
    </DatasetSaveProvider>
  );
}
