import { Avatar } from '@mastra/playground-ui/components/Avatar';
import { Sidebar, useSidebar } from '@mastra/playground-ui/components/Sidebar';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { Link, useParams } from 'react-router';

import { useFactoryAuth } from '../../../../hooks/useFactoryAuth';
import { accountName } from '../services/accountName';
import type { FactoryAuthState } from '../services/auth';
import { useSettingsLinkState, useSettingsOpen } from '../../settings/hooks/useSettingsOpen';
import { settingsSectionPath } from '../../settings/settingsSections';
import { IconSettingsSliderHor } from '@mastra/playground-ui/icons/central/IconSettingsSliderHor';

export function SidebarSettingsLink() {
  const auth = useFactoryAuth();
  const { factoryId } = useParams<{ factoryId: string }>();
  const settingsOpen = useSettingsOpen();
  const backToAppState = useSettingsLinkState();
  const { state: sidebarState, setOpenMobile } = useSidebar();

  if (!factoryId) return null;

  // In the footer's list, so the skeleton's own list sits in a row of it.
  if (auth.isLoading) {
    return (
      <li>
        <Sidebar.NavSkeleton label="Checking sign-in" rows={1} />
      </li>
    );
  }

  const account = auth.data;
  const userName = signedInName(account);
  const url = settingsSectionPath(factoryId, 'account');

  return (
    <Sidebar.NavLink
      link={{ name: 'Settings', url }}
      isActive={settingsOpen}
      render={
        <Link
          id="sidebar-settings-link"
          to={url}
          state={backToAppState}
          aria-label={userName ? `Settings for ${userName}` : 'Settings'}
          onClick={() => setOpenMobile(false)}
        >
          {userName ? (
            <Avatar src={account?.user?.avatarUrl} name={userName} size="inline" />
          ) : (
            <IconSettingsSliderHor aria-hidden="true" />
          )}
          <Sidebar.NavLabel>
            <Txt as="span" variant="label" tone="ink">
              {userName ?? 'Settings'}
            </Txt>
          </Sidebar.NavLabel>
          {userName && sidebarState !== 'collapsed' && <IconSettingsSliderHor aria-hidden="true" />}
        </Link>
      }
    />
  );
}

function signedInName(account: FactoryAuthState | undefined): string | undefined {
  if (!account?.authEnabled || !account.authenticated) return undefined;
  return accountName(account.user) ?? 'User';
}
