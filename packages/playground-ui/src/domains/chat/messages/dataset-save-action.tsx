import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { useState } from 'react';
import { useDatasetSaveContext } from '../context/dataset-save-context-value';
import type { DatasetSaveContextValue } from '../context/dataset-save-context-value';
import { Button } from '@/ds/components/Button';
import { Spinner } from '@/ds/components/Spinner';
import { Txt } from '@/ds/components/Txt';
import { IconServer1 } from '@/ds/icons/central/IconServer1';
import { controlStateColorTransition } from '@/ds/primitives/transitions';
import { quietTextHover } from '@/ds/primitives/typography';
import { cn } from '@/utils/cn';
import { toast } from '@/utils/toast';

const toJson = (value: unknown) => JSON.stringify(value, null, 2);

/** The conversation as one item: the messages before the last reply as input, that reply as ground truth. */
function conversationToItem(messages: MastraDBMessage[]) {
  const lastMessage = messages[messages.length - 1];
  if (lastMessage?.role === 'assistant') {
    return { input: toJson(messages.slice(0, -1)), groundTruth: toJson(lastMessage) };
  }
  return { input: toJson(messages), groundTruth: '' };
}

/**
 * Dataset save action button shown on user messages in test chat mode.
 * Saves the individual message text as a dataset item.
 */
export interface DatasetSaveActionProps {
  /** Text of the message this action saves to a dataset. */
  messageText: string;
}

export function DatasetSaveAction({ messageText }: DatasetSaveActionProps) {
  const ctx = useDatasetSaveContext();
  if (!ctx) return null;
  return <DatasetSaveActionInner messageText={messageText} renderDialog={ctx.renderDialog} />;
}

function DatasetSaveActionInner({
  messageText,
  renderDialog,
}: DatasetSaveActionProps & Pick<DatasetSaveContextValue, 'renderDialog'>) {
  const [dialogOpen, setDialogOpen] = useState(false);

  return (
    <>
      <Button
        variant="default"
        size="icon-md"
        tooltip="Save to dataset"
        className={cn(quietTextHover, 'bg-transparent')}
        onClick={() => setDialogOpen(true)}
      >
        <IconServer1 />
      </Button>
      {renderDialog({
        open: dialogOpen,
        onOpenChange: setDialogOpen,
        initialInput: toJson(messageText),
        initialGroundTruth: '',
      })}
    </>
  );
}

/**
 * Button shown at the bottom of the thread to save the full conversation history.
 * Only renders inside a `DatasetSaveProvider` (test chat mode).
 */
export function SaveFullConversationAction() {
  const ctx = useDatasetSaveContext();
  if (!ctx) return null;
  return <SaveFullConversationInner ctx={ctx} />;
}

function SaveFullConversationInner({ ctx }: { ctx: DatasetSaveContextValue }) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [item, setItem] = useState({ input: '', groundTruth: '' });
  const [isLoading, setIsLoading] = useState(false);

  const handleClick = async () => {
    setIsLoading(true);
    try {
      setItem(conversationToItem(await ctx.loadMessages()));
      setDialogOpen(true);
    } catch (error) {
      toast.error(`Failed to fetch thread messages: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={() => void handleClick()}
        disabled={isLoading}
        className={cn(
          quietTextHover,
          controlStateColorTransition,
          'mx-auto flex cursor-pointer items-center gap-1.5 py-3 disabled:opacity-50',
        )}
      >
        {isLoading ? <Spinner className="size-3.5" /> : <IconServer1 className="size-icon-sm" />}
        <Txt as="span" variant="meta" className="block">
          Save full conversation to dataset
        </Txt>
      </button>
      {ctx.renderDialog({
        open: dialogOpen,
        onOpenChange: setDialogOpen,
        initialInput: item.input,
        initialGroundTruth: item.groundTruth,
      })}
    </>
  );
}
