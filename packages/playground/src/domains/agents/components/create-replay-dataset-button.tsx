import { Button } from '@mastra/playground-ui/components/Button';
import { useState } from 'react';
import { CreateReplayDatasetDialog } from './create-replay-dataset-dialog';
import type { ReplaySource } from './create-replay-dataset-dialog';

export function CreateReplayDatasetButton({ source }: { source: ReplaySource }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="default" onClick={() => setOpen(true)}>
        Create replay dataset
      </Button>
      {open && <CreateReplayDatasetDialog source={source} onClose={() => setOpen(false)} />}
    </>
  );
}
