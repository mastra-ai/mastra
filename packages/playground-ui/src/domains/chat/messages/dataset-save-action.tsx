import { useState } from 'react';
import { useDatasetSaveContext } from '../context/dataset-save-context-value';
import { DatasetSaveDialog } from './dataset-save-dialog';
import { Button } from '@/ds/components/Button';
import { IconServer1 } from '@/ds/icons/central/IconServer1';
import { quietTextHover } from '@/ds/primitives/typography';
import { cn } from '@/utils/cn';

export interface DatasetSaveActionProps {
  /** Text of the message this action saves to a dataset. */
  messageText: string;
}

/** "Save to dataset" on a message: saves its text as a dataset item. Shown only under a `DatasetSaveProvider`. */
export function DatasetSaveAction({ messageText }: DatasetSaveActionProps) {
  const save = useDatasetSaveContext();
  const [dialogOpen, setDialogOpen] = useState(false);
  if (!save) return null;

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
      <DatasetSaveDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        draft={{ input: JSON.stringify(messageText, null, 2), groundTruth: '' }}
      />
    </>
  );
}
