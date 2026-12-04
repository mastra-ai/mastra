import { Sidebar } from '@mastra/playground-ui/components/Sidebar';
import { useParams } from 'react-router';

import { useFactoryQuery } from '../../../../hooks/useFactories';
import { useLastKnownHasRepositories } from '../../../layouts/navMemory';
import { useOpenNewUserSession } from '../hooks/useOpenNewUserSession';
import { IconPlusMedium } from '@mastra/playground-ui/icons/central/IconPlusMedium';

export function SidebarNewSessionButton() {
  const { factoryId } = useParams<{ factoryId: string }>();
  const factory = useFactoryQuery(factoryId);
  const openNewUserSession = useOpenNewUserSession();

  const hasRepositories = (factory.data?.repositories.length ?? 0) > 0;
  // For the boot shell, which draws this row before the factory loads.
  useLastKnownHasRepositories(factoryId, factory.data && hasRepositories);
  if (!factoryId || !hasRepositories) return null;

  return (
    <Sidebar.NavList>
      <Sidebar.NavLink
        render={
          <button type="button" onClick={() => openNewUserSession(factoryId)}>
            <IconPlusMedium />
            <Sidebar.NavLabel>New session</Sidebar.NavLabel>
          </button>
        }
      />
    </Sidebar.NavList>
  );
}
