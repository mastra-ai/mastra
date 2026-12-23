import { Button } from '@mastra/playground-ui/components/Button';
import {
  Dialog,
  DialogAction,
  DialogCancel,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@mastra/playground-ui/components/Dialog';
import { toast } from '@mastra/playground-ui/components/Toaster';
import { SettingsSkeleton } from '@mastra/playground-ui/new/settings';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';

import { queryKeys } from '../../../../api/keys';

import {
  useGithubSwitchQuery,
  useLinkExistingGithubConnectionMutation,
  useSwitchGithubAppsMutation,
} from '../../../../hooks/useGithubApps';
import { useGithubStatusQuery } from '../../../../hooks/useGithubStatus';
import { PLATFORM_CONNECT_PROVIDERS } from '../../factory/services/platformConnect';
import { GithubAppsRequestError } from '../../workspaces/services/githubApps';
import type {
  GithubSwitchConnection,
  GithubSwitchMissing,
  GithubSwitchStatus,
} from '../../workspaces/services/githubApps';
import { RetryRow } from './common/ConnectionStateRows';
import { IntegrationItem } from './IntegrationItem';
import { PlatformConnectButton, PlatformReconnectButton } from './PlatformProviderConnections';
import { IconArrowRightLeft } from '@mastra/playground-ui/icons/central/IconArrowRightLeft';

/** The Connect provider Factory's GitHub app is installed through. */
export const FACTORY_GITHUB_APP = 'github';

export const FACTORY_GITHUB_APP_NAME = PLATFORM_CONNECT_PROVIDERS[FACTORY_GITHUB_APP].displayName;

/** What the app does on GitHub. */
export const FACTORY_GITHUB_APP_ROLE = 'Pushes branches, opens pull requests and reviews them.';

/** Why an org on the legacy app should switch. */
export const FACTORY_GITHUB_APP_REASON =
  'Factory now works with GitHub through one app on Mastra Connect. Switching moves your linked repositories, cards and open pull requests over.';

/** What someone who isn't an org admin sees: only admins install the app. */
export const GITHUB_ADMIN_REQUIRED = 'An organization admin connects GitHub for Factory.';

/** Why an existing connection can be used instead of installing the app. */
export const EXISTING_GITHUB_CONNECTION_DESCRIPTION =
  'Already connected to your organization through Mastra Connect. Use it here instead of installing the app again.';

export function existingGithubConnectionName(connection: GithubSwitchConnection): string {
  return `${FACTORY_GITHUB_APP_NAME} on ${connection.accountLogin ?? 'GitHub'}`;
}

/** Links one of the org's existing app connections to Factory. */
export function UseExistingGithubConnectionButton({
  connection,
  size = 'sm',
}: {
  connection: GithubSwitchConnection;
  size?: 'sm' | 'md';
}) {
  const link = useLinkExistingGithubConnectionMutation();
  const use = () =>
    link.mutate(connection.id, {
      onSuccess: () => toast.success(`Factory now uses the ${existingGithubConnectionName(connection)}`),
      onError: error =>
        toast.error(
          error instanceof GithubAppsRequestError && error.status === 404
            ? 'That connection is no longer available.'
            : `Couldn't use the connection: ${error.message}`,
        ),
    });
  return (
    <Button
      size={size}
      disabled={link.isPending}
      aria-label={`Use the ${existingGithubConnectionName(connection)}`}
      onClick={use}
    >
      {link.isPending ? 'Using…' : 'Use'}
    </Button>
  );
}

/** What still blocks the switch, one line each. */
export function describeMissing(missing: GithubSwitchMissing): string[] {
  return [
    ...missing.unreadable.map(({ message }) => `Couldn't read the ${FACTORY_GITHUB_APP_NAME}: ${message}`),
    ...missing.accounts.map(({ accountLogin }) => `Install the ${FACTORY_GITHUB_APP_NAME} on ${accountLogin}`),
    ...missing.repositories.map(({ slug }) => `Give the ${FACTORY_GITHUB_APP_NAME} access to ${slug}`),
  ];
}

/**
 * Switches to the GitHub app once it reaches everything, for an org with nothing on the legacy app to move,
 * so it never has to choose to switch. Runs once; a failure can be retried from the mutation.
 */
export function useSwitchWhenReady(ready: boolean) {
  const switchApps = useSwitchGithubAppsMutation();
  const switchedOnce = useRef(false);
  useEffect(() => {
    if (!ready || switchedOnce.current) return;
    switchedOnce.current = true;
    switchApps.mutate();
  }, [ready, switchApps]);
  return switchApps;
}

/**
 * GitHub for an org that hasn't switched to the GitHub app on Mastra Connect. The legacy app isn't shown or
 * offered: an admin installs the GitHub app, and Factory switches to it, on its own when there is nothing on the
 * legacy app to move, otherwise when the admin confirms. Anyone else is told an admin sets it up. Servers without
 * the switch don't report a mode, so nothing is asked of them.
 */
export function GithubAppsSwitchRows() {
  const github = useGithubStatusQuery().data;
  const legacy = github?.mode === 'legacy';
  const query = useGithubSwitchQuery(legacy);
  const queryClient = useQueryClient();
  // Another admin switched the org after GitHub status was cached: refetch it, so the page shows GitHub connected.
  const switchedSinceStatus = legacy && query.data?.mode === 'connect';
  useEffect(() => {
    if (switchedSinceStatus) void queryClient.invalidateQueries({ queryKey: queryKeys.githubStatus() });
  }, [switchedSinceStatus, queryClient]);
  if (!legacy) return null;
  if (query.isPending) return <SettingsSkeleton variant="item" label="Loading the GitHub app" rows={1} />;
  if (query.isError) {
    return (
      <RetryRow
        label="GitHub"
        provider="github"
        errorMsg={`Couldn't load the ${FACTORY_GITHUB_APP_NAME}.`}
        onRetry={() => void query.refetch()}
      />
    );
  }
  const status = query.data;
  if (!status) return <IntegrationItem provider="github" name="GitHub" description={GITHUB_ADMIN_REQUIRED} />;
  if (status.mode !== 'legacy') return null;
  // Status lists only usable legacy installations; the plan also counts suspended ones the switch still moves.
  const moving = status.plan?.moving === true || github.installations.length > 0;
  return (
    <>
      <GithubAppRow status={status} />
      {status.available.map(connection => (
        <IntegrationItem
          key={connection.id}
          provider="github"
          name={existingGithubConnectionName(connection)}
          description={EXISTING_GITHUB_CONNECTION_DESCRIPTION}
        >
          <UseExistingGithubConnectionButton connection={connection} />
        </IntegrationItem>
      ))}
      {moving ? <SwitchRow status={status} /> : <SwitchWhenReadyRow status={status} />}
    </>
  );
}

function SwitchWhenReadyRow({ status }: { status: GithubSwitchStatus }) {
  const switchApps = useSwitchWhenReady(status.plan?.ready === true);
  if (switchApps.isPending) {
    return (
      <IntegrationItem
        provider="github"
        name="GitHub"
        description={`Setting up GitHub on the ${FACTORY_GITHUB_APP_NAME}…`}
      />
    );
  }
  if (switchApps.isError) {
    return (
      <IntegrationItem
        provider="github"
        name="GitHub"
        error={`Couldn't set up GitHub on the app. ${switchApps.error.message}`}
      >
        <Button size="sm" onClick={() => switchApps.mutate()}>
          Try again
        </Button>
      </IntegrationItem>
    );
  }
  // With no app installed the app's row already says so; anything else holding the switch back is named here.
  const plan = status.plan;
  const blockers = plan && !plan.ready && !plan.missing.app ? describeMissing(plan.missing) : [];
  if (blockers.length === 0) return null;
  return (
    <IntegrationItem
      provider="github"
      name="GitHub"
      description={
        <ul aria-label="Before you can switch" className="list-disc pl-4">
          {blockers.map(blocker => (
            <li key={blocker}>{blocker}</li>
          ))}
        </ul>
      }
    />
  );
}

function GithubAppRow({ status }: { status: GithubSwitchStatus }) {
  const expired = status.connections.find(connection => connection.status === 'needs_reauth');
  const active = status.connections.filter(connection => connection.status === 'active');
  const accounts = active.flatMap(connection => (connection.accountLogin ? [connection.accountLogin] : []));
  const installed =
    active.length === 0
      ? 'Not installed.'
      : accounts.length > 0
        ? `Installed on ${accounts.join(', ')}.`
        : 'Installed.';
  return (
    <IntegrationItem
      provider="github"
      name="GitHub"
      description={`${FACTORY_GITHUB_APP_ROLE} ${installed}`}
      error={expired ? 'Needs reauthorization' : undefined}
    >
      {expired ? <PlatformReconnectButton provider={FACTORY_GITHUB_APP} connectionId={expired.id} /> : null}
      <PlatformConnectButton provider={FACTORY_GITHUB_APP} />
    </IntegrationItem>
  );
}

function SwitchRow({ status }: { status: GithubSwitchStatus }) {
  const plan = status.plan;
  const blockers = plan ? describeMissing(plan.missing) : [];
  const ready = plan?.ready === true;

  const description = ready ? (
    'The app reaches every repository linked to a project.'
  ) : plan?.missing.app ? (
    status.available.length > 0 ? (
      `Use a connection your organization already has, or install the ${FACTORY_GITHUB_APP_NAME}.`
    ) : (
      `Install the ${FACTORY_GITHUB_APP_NAME} first.`
    )
  ) : blockers.length > 0 ? (
    <ul aria-label="Before you can switch" className="list-disc pl-4">
      {blockers.map(blocker => (
        <li key={blocker}>{blocker}</li>
      ))}
    </ul>
  ) : (
    'Checking…'
  );

  return (
    <IntegrationItem
      provider="github"
      name={`Switch to the ${FACTORY_GITHUB_APP_NAME}`}
      description={
        <>
          <span className="block">{FACTORY_GITHUB_APP_REASON}</span>
          <span className="mt-1 block">{description}</span>
        </>
      }
    >
      <SwitchGithubAppsButton ready={ready} />
    </IntegrationItem>
  );
}

/** Switches the org to the GitHub app after the admin confirms moving every project. */
export function SwitchGithubAppsButton({ ready, size = 'sm' }: { ready: boolean; size?: 'sm' | 'md' }) {
  const [confirming, setConfirming] = useState(false);
  const switchApps = useSwitchGithubAppsMutation();

  const confirm = () => {
    switchApps.mutate(undefined, {
      onSuccess: () => {
        setConfirming(false);
        toast.success(`GitHub now runs on the ${FACTORY_GITHUB_APP_NAME}`);
      },
      onError: error => {
        setConfirming(false);
        toast.error(
          error instanceof GithubAppsRequestError && error.code === 'switch_preconditions_failed'
            ? "Couldn't switch yet. Check what's still missing."
            : error.message,
        );
      },
    });
  };

  return (
    <>
      <Button size={size} icon={<IconArrowRightLeft />} disabled={!ready} onClick={() => setConfirming(true)}>
        Switch
      </Button>
      {confirming && (
        <Dialog open onOpenChange={open => !open && setConfirming(false)} pending={switchApps.isPending}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Switch GitHub to the {FACTORY_GITHUB_APP_NAME}?</DialogTitle>
              <DialogDescription>
                Factory will read and write GitHub through the {FACTORY_GITHUB_APP_NAME} for every project in this
                organization. Linked repositories, cards and pull requests carry over. You can't switch back from here.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <DialogCancel>Cancel</DialogCancel>
              <DialogAction onConfirm={confirm}>{switchApps.isPending ? 'Switching…' : 'Switch'}</DialogAction>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
