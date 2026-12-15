import { Button } from '@/ds/components/Button';
import { EmptyState } from '@/ds/components/EmptyState';
import { EmptyStateArt } from '@/ds/components/EmptyStateArt';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import { IconSquareArrowTopRight } from '@/ds/icons/central/IconSquareArrowTopRight';

export interface NoDatasetsInfoProps {
  onCreateClick?: () => void;
}

export const NoDatasetsInfo = ({ onCreateClick }: NoDatasetsInfoProps = {}) => (
  <EmptyState
    variant="fill"
    layout="split"
    iconSlot={<EmptyStateArt name="datasets" />}
    titleSlot="No Datasets yet"
    descriptionSlot="Create your first dataset to start evaluating your agents and workflows."
    actionSlot={
      <div className="flex flex-wrap gap-2">
        {onCreateClick && (
          <Button variant="primary" onClick={onCreateClick} icon={<IconPlusMedium />}>
            New dataset
          </Button>
        )}
        <Button
          render={<a href="https://mastra.ai/docs/evals/datasets" target="_blank" rel="noopener noreferrer" />}
          icon={<IconSquareArrowTopRight />}
        >
          Datasets documentation
        </Button>
      </div>
    }
  />
);
