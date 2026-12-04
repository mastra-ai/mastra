import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { useState } from 'react';
import { conversationAsDatasetItem } from './conversation-as-dataset-item';
import type { DatasetSaveDraft } from './dataset-save-dialog';
import { DatasetSaveDialog } from './dataset-save-dialog';
import { Button } from '@/ds/components/Button';
import { IconServer1 } from '@/ds/icons/central/IconServer1';
import { usePendingAction } from '@/hooks/use-pending-action';
import { toast } from '@/utils/toast';

/** The button and its dialog, once the host can load the conversation. */
export function SaveFullConversation({ onLoadConversation }: { onLoadConversation: () => Promise<MastraDBMessage[]> }) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [draft, setDraft] = useState<DatasetSaveDraft>({ input: '', groundTruth: '' });
  const load = usePendingAction(
    async () => {
      setDraft(conversationAsDatasetItem(await onLoadConversation()));
      setDialogOpen(true);
    },
    { onError: error => toast.error(`Failed to fetch thread messages: ${errorMessage(error)}`) },
  );

  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        className="mx-auto my-3"
        icon={<IconServer1 />}
        loading={load.isRunning}
        onClick={() => void load.run()}
      >
        Save full conversation to dataset
      </Button>
      <DatasetSaveDialog open={dialogOpen} onOpenChange={setDialogOpen} draft={draft} />
    </>
  );
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : 'Unknown error');
