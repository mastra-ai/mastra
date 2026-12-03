import { MAX_OAUTH_ACCOUNTS_PER_PROVIDER } from '@internal/factory-contract';
import type { OAuthStartResponse, ProviderAccountInfo, ProviderInfo } from '@mastra/client-js';
import {
  useRemoveProviderAccount,
  useRemoveProviderKey,
  useRenameProviderAccount,
  useSignOutProviderOAuth,
  useStartProviderOAuth,
} from '@mastra/react/hooks/factory';
import { useState } from 'react';
import { RenameSessionDialog } from '../../sessions-nav/rename-session-dialog';
import { providerDisplayName } from '../model-picker-catalog';
import { ConnectedRow, ProviderIcon } from '../provider-rows';
import {
  CREDENTIAL_STATUS,
  SIGN_IN_EXPIRED_STATUS,
  accountLabel,
  accountOwnerDetail,
  soleAccountDetail,
  accountsAt,
  signInRequest,
} from './provider-credential';
import type { CredentialScope, ProviderCredential, SignInTarget } from './provider-credential';
import { Button } from '@/ds/components/Button';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import type { StatusPresentation } from '@/ds/components/StatusIndicators';
import { Status } from '@/ds/components/StatusIndicators';
import { toast } from '@/ds/components/Toaster';
import { IconArrowBoxLeft } from '@/ds/icons/central/IconArrowBoxLeft';

import { IconArrowRotateClockwise } from '@/ds/icons/central/IconArrowRotateClockwise';
import { IconDotGrid1x3Horizontal } from '@/ds/icons/central/IconDotGrid1x3Horizontal';
import { IconKey2 } from '@/ds/icons/central/IconKey2';
import { IconPencil } from '@/ds/icons/central/IconPencil';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import { TrashIcon } from '@/ds/icons/TrashIcon';
import { SettingsItem, SettingsItemIcon } from '@/ds/new/settings';

export interface ProviderConnection {
  provider: ProviderInfo;
  status: StatusPresentation;
  credential: ProviderCredential | undefined;
  signInExpired: boolean;
}

const SIGNING_OUT_STATUS: StatusPresentation = {
  label: 'Signing out…',
  tone: 'progress',
  description: 'Ending the provider sign-in',
};
const REMOVING_STATUS: StatusPresentation = {
  label: 'Removing…',
  tone: 'progress',
  description: 'Deleting the saved API key',
};
const REMOVING_ACCOUNT_STATUS: StatusPresentation = {
  label: 'Removing…',
  tone: 'progress',
  description: 'Signing this account out',
};
const STARTING_SIGN_IN_STATUS: StatusPresentation = {
  label: 'Starting sign-in…',
  tone: 'progress',
  description: 'Opening the provider sign-in',
};

function pendingStatus(pending: {
  signingOut: boolean;
  removing: boolean;
  startingSignIn: boolean;
}): StatusPresentation | undefined {
  if (pending.signingOut) return SIGNING_OUT_STATUS;
  if (pending.removing) return REMOVING_STATUS;
  if (pending.startingSignIn) return STARTING_SIGN_IN_STATUS;
  return undefined;
}

export function ConnectedProviderRow({
  connection,
  requestScope,
  disabled,
  onUpdateKey,
  onOAuthStarted,
  variant = 'list',
}: {
  /** `list`: an `li` of a `ProviderRows` list. `settings`: a `SettingsItem` in a settings card. */
  variant?: 'list' | 'settings';
  connection: ProviderConnection;
  requestScope: CredentialScope | undefined;
  disabled: boolean;
  onUpdateKey: () => void;
  onOAuthStarted?: (provider: string, session: OAuthStartResponse) => void;
}) {
  const { provider, status, credential, signInExpired } = connection;
  const displayName = providerDisplayName(provider.provider);
  const signOutMutation = useSignOutProviderOAuth();
  const removeKeyMutation = useRemoveProviderKey();
  const startOAuthMutation = useStartProviderOAuth();
  const removeAccountMutation = useRemoveProviderAccount();
  const renameAccountMutation = useRenameProviderAccount();
  const [renaming, setRenaming] = useState<{ account: ProviderAccountInfo; name: string }>();
  const pending = pendingStatus({
    signingOut: signOutMutation.isPending,
    removing: removeKeyMutation.isPending,
    startingSignIn: startOAuthMutation.isPending,
  });

  const signOut = () => {
    signOutMutation.mutate(
      { provider: provider.provider, scope: requestScope },
      { onError: error => toast.error(error.message || 'Failed to sign out') },
    );
  };

  const startSignIn = (onStarted: (provider: string, session: OAuthStartResponse) => void, target?: SignInTarget) => {
    startOAuthMutation.mutate(signInRequest(provider, requestScope, target), {
      onSuccess: session => onStarted(provider.provider, session),
      onError: error => toast.error(error.message || 'Failed to start sign-in'),
    });
  };

  const removeKey = () => {
    removeKeyMutation.mutate(
      { provider: provider.provider, scope: requestScope },
      { onError: error => toast.error(error.message || 'Failed to remove API key') },
    );
  };

  const removeAccount = (accountId: string) => {
    removeAccountMutation.mutate(
      { provider: provider.provider, accountId, scope: requestScope },
      { onError: error => toast.error(error.message || 'Failed to remove account') },
    );
  };

  const onSignInStarted = provider.oauth?.supported === true ? onOAuthStarted : undefined;
  const accounts = credential === 'oauth' ? accountsAt(provider, requestScope ?? 'user') : [];
  const several = accounts.length > 1;
  const sole = accounts.length === 1 ? accounts[0] : undefined;
  const soleDetail = sole ? soleAccountDetail(sole) : [];
  // Each account row says whether its own sign-in expired. One expired
  // subscription does not stop the provider: the others still serve requests.
  const accountsStatus = accounts.every(account => account.expired) ? undefined : CREDENTIAL_STATUS.oauth;
  const rowStatus = several ? accountsStatus : status;
  const removingAccountId = removeAccountMutation.isPending ? removeAccountMutation.variables.accountId : undefined;
  // The provider's credentials change one action at a time.
  const locked = disabled || pending !== undefined || removingAccountId !== undefined;
  // A server that lists no account holds one sign-in per provider, and would replace it.
  const canAddAccount = accounts.length > 0 && accounts.length < MAX_OAUTH_ACCOUNTS_PER_PROVIDER;
  const menu = credential ? (
    <CredentialMenu
      displayName={displayName}
      credential={credential}
      disabled={locked}
      onSignInAgain={onSignInStarted && signInExpired && !several ? () => startSignIn(onSignInStarted) : undefined}
      onAddAccount={
        onSignInStarted && canAddAccount ? () => startSignIn(onSignInStarted, { addAccount: true }) : undefined
      }
      onRename={sole ? () => setRenaming({ account: sole, name: accountLabel(sole, 0) }) : undefined}
      signOutLabel={several ? 'Sign out of all accounts' : 'Sign out'}
      onSignOut={signOut}
      onUpdateKey={provider.connectWithMastraAccount ? undefined : onUpdateKey}
      onRemoveKey={removeKey}
    />
  ) : undefined;

  const renameDialog = renaming && (
    <RenameSessionDialog
      name={renaming.name}
      heading="Rename account"
      inputLabel="Account name"
      description={renaming.account.owner ? `Signed in as ${renaming.account.owner}.` : undefined}
      onRename={label =>
        renameAccountMutation.mutateAsync({
          provider: provider.provider,
          accountId: renaming.account.id,
          label,
          scope: requestScope,
        })
      }
      onClose={() => setRenaming(undefined)}
    />
  );

  if (variant === 'settings') {
    return (
      <>
        <SettingsItem
          media={
            <SettingsItemIcon>
              {/* The span keeps each brand icon's own optical size. */}
              <span className="flex">
                <ProviderIcon provider={provider.provider} />
              </span>
            </SettingsItemIcon>
          }
          title={displayName}
          description={<Status presentation={pending ?? status} />}
        >
          {menu}
        </SettingsItem>
        {renameDialog}
      </>
    );
  }

  return (
    <>
      <ConnectedRow
        icon={<ProviderIcon provider={provider.provider} />}
        title={displayName}
        detail={
          soleDetail.length > 0 && (
            <span className="flex flex-wrap gap-x-2">
              {soleDetail.map(part => (
                <span key={part}>{part}</span>
              ))}
            </span>
          )
        }
        status={pending ?? rowStatus}
      >
        {menu}
      </ConnectedRow>
      {several &&
        accounts.map((account, index) => (
          <AccountRow
            key={account.id}
            providerName={displayName}
            account={account}
            label={accountLabel(account, index)}
            removing={removingAccountId === account.id}
            disabled={locked}
            onSignInAgain={onSignInStarted ? () => startSignIn(onSignInStarted, { accountId: account.id }) : undefined}
            onRename={() => setRenaming({ account, name: accountLabel(account, index) })}
            onRemove={() => removeAccount(account.id)}
          />
        ))}
      {renameDialog}
    </>
  );
}

/** One of several subscriptions of a provider, under the provider's row. */
function AccountRow({
  providerName,
  account,
  label,
  removing,
  disabled,
  onSignInAgain,
  onRename,
  onRemove,
}: {
  providerName: string;
  account: ProviderAccountInfo;
  label: string;
  removing: boolean;
  disabled: boolean;
  onSignInAgain: (() => void) | undefined;
  onRename: () => void;
  onRemove: () => void;
}) {
  return (
    <ConnectedRow
      // An empty icon slot lines the label up under the provider's name.
      icon={<span aria-hidden="true" className="size-icon-md shrink-0" />}
      title={label}
      detail={accountOwnerDetail(account, label)}
      status={removing ? REMOVING_ACCOUNT_STATUS : account.expired ? SIGN_IN_EXPIRED_STATUS : undefined}
    >
      <DropdownMenu>
        <DropdownMenu.Trigger
          render={
            <Button variant="ghost" size="icon-sm" aria-label={`${providerName} ${label} actions`} disabled={disabled}>
              <IconDotGrid1x3Horizontal />
            </Button>
          }
        />
        <DropdownMenu.Content align="end">
          {account.expired && onSignInAgain && (
            <>
              <DropdownMenu.Item onClick={onSignInAgain}>
                <IconArrowRotateClockwise /> Sign in again
              </DropdownMenu.Item>
              <DropdownMenu.Separator />
            </>
          )}
          <DropdownMenu.Item onClick={onRename}>
            <IconPencil /> Rename
          </DropdownMenu.Item>
          <DropdownMenu.Separator />
          <DropdownMenu.Item variant="destructive" onClick={onRemove}>
            <IconArrowBoxLeft /> Remove account
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu>
    </ConnectedRow>
  );
}

function CredentialMenu({
  displayName,
  credential,
  disabled,
  onSignInAgain,
  onAddAccount,
  onRename,
  signOutLabel,
  onSignOut,
  onUpdateKey,
  onRemoveKey,
}: {
  displayName: string;
  credential: ProviderCredential;
  disabled: boolean;
  onSignInAgain: (() => void) | undefined;
  onAddAccount: (() => void) | undefined;
  onRename: (() => void) | undefined;
  signOutLabel: string;
  onSignOut: () => void;
  onUpdateKey: (() => void) | undefined;
  onRemoveKey: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger
        render={
          <Button variant="ghost" size="icon-sm" aria-label={`${displayName} actions`} disabled={disabled}>
            <IconDotGrid1x3Horizontal />
          </Button>
        }
      />
      <DropdownMenu.Content align="end">
        {credential === 'oauth' ? (
          <>
            {onSignInAgain && (
              <DropdownMenu.Item onClick={onSignInAgain}>
                <IconArrowRotateClockwise /> Sign in again
              </DropdownMenu.Item>
            )}
            {onAddAccount && (
              <DropdownMenu.Item onClick={onAddAccount}>
                <IconPlusMedium /> Add another account
              </DropdownMenu.Item>
            )}
            {onRename && (
              <DropdownMenu.Item onClick={onRename}>
                <IconPencil /> Rename account
              </DropdownMenu.Item>
            )}
            {(onSignInAgain || onAddAccount || onRename) && <DropdownMenu.Separator />}
            <DropdownMenu.Item variant="destructive" onClick={onSignOut}>
              <IconArrowBoxLeft /> {signOutLabel}
            </DropdownMenu.Item>
          </>
        ) : (
          <>
            {onUpdateKey && (
              <>
                <DropdownMenu.Item onClick={onUpdateKey}>
                  <IconKey2 /> Update key
                </DropdownMenu.Item>
                <DropdownMenu.Separator />
              </>
            )}
            <DropdownMenu.Item variant="destructive" onClick={onRemoveKey}>
              <TrashIcon /> Remove key
            </DropdownMenu.Item>
          </>
        )}
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}
