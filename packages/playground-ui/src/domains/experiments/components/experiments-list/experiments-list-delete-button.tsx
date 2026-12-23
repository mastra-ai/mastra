import type { DatasetExperiment } from '@mastra/client-js';
import type { MouseEvent } from 'react';
import { Button } from '@/ds/components/Button';
import { TrashIcon } from '@/ds/icons/TrashIcon';

export function ExperimentsListDeleteButton({
  experiment,
  onClick,
}: {
  experiment: DatasetExperiment;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      tooltip="Delete experiment"
      aria-label={`Delete experiment ${experiment.name ?? experiment.id}`}
      onClick={(event: MouseEvent) => {
        event.stopPropagation();
        onClick();
      }}
    >
      <TrashIcon />
    </Button>
  );
}
