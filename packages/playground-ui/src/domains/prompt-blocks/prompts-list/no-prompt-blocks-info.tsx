import { Button } from '@/ds/components/Button';
import { EmptyState } from '@/ds/components/EmptyState';
import { EmptyStateArt } from '@/ds/components/EmptyStateArt';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import { IconSquareArrowTopRight } from '@/ds/icons/central/IconSquareArrowTopRight';
import { useLinkComponent } from '@/lib/framework';

export const NoPromptBlocksInfo = ({ canCreate }: { canCreate: boolean }) => {
  const { Link, paths } = useLinkComponent();

  return (
    <EmptyState
      variant="fill"
      layout="split"
      iconSlot={<EmptyStateArt name="prompts" />}
      titleSlot="No Prompts yet"
      descriptionSlot={
        canCreate
          ? 'Create a reusable prompt block and reference it in your agent instructions.'
          : 'There are no prompt blocks yet. Prompt blocks are reusable content that can be referenced in your agent instructions.'
      }
      actionSlot={
        <div className="flex flex-wrap gap-2">
          {canCreate && (
            <Button
              render={<Link href={paths.cmsPromptBlockCreateLink()} />}
              variant="primary"
              icon={<IconPlusMedium />}
            >
              Create prompt
            </Button>
          )}
          <Button
            render={
              <a
                href="https://mastra.ai/docs/editor/overview#prompt-blocks"
                target="_blank"
                rel="noopener noreferrer"
              />
            }
            icon={<IconSquareArrowTopRight />}
          >
            Prompts documentation
          </Button>
        </div>
      }
    />
  );
};
