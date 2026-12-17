import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { useState } from 'react';
import { conversationAsDatasetItem } from './conversation-as-dataset-item';
import type { DatasetSaveDraft } from './dataset-save-dialog';
import { DatasetSaveDialog } from './dataset-save-dialog';
import { Spinner } from '@/ds/components/Spinner';
import { Txt } from '@/ds/components/Txt';
import { IconServer1 } from '@/ds/icons/central/IconServer1';
import { controlStateColorTransition } from '@/ds/primitives/transitions';
import { quietTextHover } from '@/ds/primitives/typography';
import { usePendingAction } from '@/hooks/use-pending-action';
import { cn } from '@/utils/cn';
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
      <button
        type="button"
        onClick={() => void load.run()}
        disabled={load.isRunning}
        className={cn(
          quietTextHover,
          controlStateColorTransition,
          'mx-auto flex cursor-pointer items-center gap-1.5 py-3 disabled:opacity-50',
        )}
      >
        {load.isRunning ? <Spinner className="size-3.5" /> : <IconServer1 className="size-icon-sm" />}
        <Txt as="span" variant="meta" className="block">
          Save full conversation to dataset
        </Txt>
      </button>
      <DatasetSaveDialog open={dialogOpen} onOpenChange={setDialogOpen} draft={draft} />
    </>
  );
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : 'Unknown error');
