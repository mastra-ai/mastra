import { Button } from '@/ds/components/Button';
import { EmptyState } from '@/ds/components/EmptyState';
import { EmptyStateArt } from '@/ds/components/EmptyStateArt';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import { IconSquareArrowTopRight } from '@/ds/icons/central/IconSquareArrowTopRight';

export const NoExperimentsInfo = ({ onRunExperiment }: { onRunExperiment?: () => void }) => (
  <EmptyState
    variant="fill"
    layout="split"
    iconSlot={<EmptyStateArt name="experiments" />}
    titleSlot="No Experiments yet"
    descriptionSlot="Run an experiment from a dataset to evaluate your agents and workflows."
    actionSlot={
      <div className="flex flex-wrap gap-2">
        {onRunExperiment && (
          <Button variant="primary" onClick={onRunExperiment} icon={<IconPlusMedium />}>
            New experiment
          </Button>
        )}
        <Button
          render={<a href="https://mastra.ai/docs/evals/experiments" target="_blank" rel="noopener noreferrer" />}
          icon={<IconSquareArrowTopRight />}
        >
          Experiments documentation
        </Button>
      </div>
    }
  />
);
