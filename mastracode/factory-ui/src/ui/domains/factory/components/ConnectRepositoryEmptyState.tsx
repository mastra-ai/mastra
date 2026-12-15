import { buttonVariants } from '@mastra/playground-ui/components/Button';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { EmptyStateArt } from '@mastra/playground-ui/components/EmptyStateArt';
import { Link } from 'react-router';

import { settingsSectionPath } from '../../settings/settingsSections';

export function ConnectRepositoryEmptyState({ factoryId }: { factoryId: string }) {
  return (
    <EmptyState
      variant="fill"
      layout="split"
      as="h2"
      iconSlot={<EmptyStateArt name="connect" />}
      titleSlot="Connect a repository to start intake"
      descriptionSlot="Link a repository in Repository settings. Its issues will appear in Intake, ready to move through planning and build."
      actionSlot={
        <Link to={settingsSectionPath(factoryId, 'repositories')} className={buttonVariants({ variant: 'primary' })}>
          Open Repository settings
        </Link>
      }
    />
  );
}
