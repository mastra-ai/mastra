import { Button } from '@mastra/playground-ui/components/Button';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { GithubIcon } from '@mastra/playground-ui/icons/GithubIcon';
import { useEffect, useRef } from 'react';

import { useSwitchGithubAppsMutation } from '../../../../../hooks/useGithubApps';
import {
  FACTORY_GITHUB_APP_ROLES,
  FACTORY_GITHUB_APPS,
  FACTORY_GITHUB_APPS_REASON,
  appName,
  describeMissing,
} from '../../../settings/components/GithubAppsSwitch';
import { ProviderConnectControl } from '../../../settings/components/PlatformProviderConnections';
import type { FactoryGithubApp, GithubSwitchStatus } from '../../services/githubApps';
import { OnboardingConnectionRow } from './OnboardingConnectionRow';

/**
 * GitHub for an org that hasn't switched yet: install both Mastra Factory apps,
 * then the org switches to them on its own, so it never starts on the legacy app.
 */
export function OnboardingGithubAppsRows({ status }: { status: GithubSwitchStatus }) {
  const switchApps = useSwitchGithubAppsMutation();
  const ready = status.plan?.ready === true;
  const switchedOnce = useRef(false);

  useEffect(() => {
    if (!ready || switchedOnce.current) return;
    switchedOnce.current = true;
    switchApps.mutate();
  }, [ready, switchApps]);

  // Missing apps show on their own rows; anything else still in the way is listed.
  const blockers = status.plan ? describeMissing(status.plan.missing) : [];

  return (
    <>
      <Txt as="p" variant="meta" tone="muted" className="px-3 pt-2.5">
        {FACTORY_GITHUB_APPS_REASON}
      </Txt>
      {FACTORY_GITHUB_APPS.map(app => (
        <GithubAppRow key={app} app={app} status={status} />
      ))}
      {blockers.length > 0 && (
        <ul aria-label="Before Factory can use the apps" className="text-muted-foreground list-disc px-3 pl-8 text-sm">
          {blockers.map(blocker => (
            <li key={blocker}>{blocker}</li>
          ))}
        </ul>
      )}
      {switchApps.isPending && (
        <Txt as="p" variant="meta" tone="muted" role="status" className="px-3 pb-2.5">
          Setting up GitHub on the Mastra Factory apps…
        </Txt>
      )}
      {switchApps.isError && (
        <div role="alert" className="flex items-center gap-3 px-3 pb-2.5">
          <Txt as="p" variant="meta" className="text-destructive-foreground min-w-0 flex-1">
            Couldn't set up GitHub on the apps: {switchApps.error.message}
          </Txt>
          <Button variant="ghost" size="sm" onClick={() => switchApps.mutate()}>
            Try again
          </Button>
        </div>
      )}
    </>
  );
}

function GithubAppRow({ app, status }: { app: FactoryGithubApp; status: GithubSwitchStatus }) {
  const connections = status.connections.filter(connection => connection.app === app);
  const expired = connections.find(connection => connection.status === 'needs_reauth');
  const accounts = connections
    .filter(connection => connection.status === 'active')
    .map(connection => connection.accountLogin ?? 'GitHub');
  const installed = accounts.length > 0;
  return (
    <OnboardingConnectionRow
      name={appName(app)}
      icon={<GithubIcon />}
      description={
        expired && !installed
          ? 'Needs reauthorization.'
          : installed
            ? `${FACTORY_GITHUB_APP_ROLES[app]} Installed on ${accounts.join(', ')}.`
            : FACTORY_GITHUB_APP_ROLES[app]
      }
      tone={expired && !installed ? 'warning' : 'muted'}
      action={
        <ProviderConnectControl
          provider={app}
          reconnectConnectionId={!installed ? expired?.id : undefined}
          label={`Install the ${appName(app)}`}
          buttonLabel={installed ? 'Add account' : expired ? 'Reconnect' : 'Install'}
          variant={installed ? 'ghost' : 'default'}
          size="md"
        />
      }
    />
  );
}
