import { Avatar } from '@mastra/playground-ui/components/Avatar';
import { Sidebar, useSidebar } from '@mastra/playground-ui/components/Sidebar';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useMemo } from 'react';
import { Link, useParams } from 'react-router';

import { useFactoryAuth } from '../../../../hooks/useFactoryAuth';
import { accountName } from '../services/accountName';
import type { FactoryAuthState } from '../services/auth';
import { useSettingsLinkState, useSettingsOpen } from '../../settings/hooks/useSettingsOpen';
import { settingsSectionPath } from '../../settings/settingsSections';
import { useLastKnownAccount } from '../../../layouts/navMemory';
import type { RememberedAccount } from '../../../layouts/navMemory';
import { IconSettingsSliderHor } from '@mastra/playground-ui/icons/central/IconSettingsSliderHor';

export function SidebarSettingsLink() {
  const auth = useFactoryAuth();
  const { factoryId } = useParams<{ factoryId: string }>();
  const loaded = useMemo(
    () => (auth.isLoading ? undefined : rememberedAccount(auth.data)),
    [auth.isLoading, auth.data],
  );
  // While sign-in is checked, the account as it was last time, so the footer reads the same on reload.
  const account = useLastKnownAccount(loaded);

  if (!factoryId) return null;

  // In the footer's list, so the skeleton's own list sits in a row of it.
  if (account === undefined) {
    return (
      <li>
        <Sidebar.NavSkeleton label="Checking sign-in" rows={1} />
      </li>
    );
  }

  return <SettingsAccountLink factoryId={factoryId} account={account} />;
}

/** The footer's row: the signed-in account, opening Settings; just Settings when nobody is signed in. */
export function SettingsAccountLink({ factoryId, account }: { factoryId: string; account: RememberedAccount }) {
  const settingsOpen = useSettingsOpen();
  const backToAppState = useSettingsLinkState();
  const { state: sidebarState, setOpenMobile } = useSidebar();
  const userName = account?.name;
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
            <Avatar src={account?.avatarUrl} name={userName} size="inline" />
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

function rememberedAccount(account: FactoryAuthState | undefined): RememberedAccount {
  const name = signedInName(account);
  return name ? { name, avatarUrl: account?.user?.avatarUrl } : null;
}

function signedInName(account: FactoryAuthState | undefined): string | undefined {
  if (!account?.authEnabled || !account.authenticated) return undefined;
  return accountName(account.user) ?? 'User';
}
