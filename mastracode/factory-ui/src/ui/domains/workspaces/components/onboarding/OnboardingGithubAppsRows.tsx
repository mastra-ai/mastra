import { Button } from '@mastra/playground-ui/components/Button';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { GithubIcon } from '@mastra/playground-ui/icons/GithubIcon';
import {
  EXISTING_GITHUB_CONNECTION_DESCRIPTION,
  FACTORY_GITHUB_APP,
  FACTORY_GITHUB_APP_NAME,
  FACTORY_GITHUB_APP_REASON,
  FACTORY_GITHUB_APP_ROLE,
  SwitchGithubAppsButton,
  UseExistingGithubConnectionButton,
  describeMissing,
  existingGithubConnectionName,
  useSwitchWhenReady,
} from '../../../settings/components/GithubAppsSwitch';
import { ProviderConnectControl } from '../../../settings/components/PlatformProviderConnections';
import type { GithubSwitchStatus } from '../../services/githubApps';
import { OnboardingConnectionRow } from './OnboardingConnectionRow';

/**
 * GitHub for an org that hasn't switched yet: install the GitHub app on Mastra Connect. With nothing on the
 * legacy app to move, the org switches to it on its own; otherwise the admin confirms moving every project.
 * The legacy app itself isn't offered.
 */
export function OnboardingGithubAppsRows({ status, moving }: { status: GithubSwitchStatus; moving: boolean }) {
  const ready = status.plan?.ready === true;
  const switchApps = useSwitchWhenReady(ready && !moving);

  // A missing app shows on its row; anything else still in the way is listed.
  const blockers = status.plan ? describeMissing(status.plan.missing) : [];

  return (
    <>
      <GithubAppRow status={status} />
      {status.available.map(connection => (
        <OnboardingConnectionRow
          key={connection.id}
          name={existingGithubConnectionName(connection)}
          icon={<GithubIcon />}
          description={EXISTING_GITHUB_CONNECTION_DESCRIPTION}
          action={<UseExistingGithubConnectionButton connection={connection} size="md" />}
        />
      ))}
      {blockers.length > 0 && (
        <ul aria-label="Before Factory can use the app" className="text-body text-muted-foreground list-disc px-3 pl-8">
          {blockers.map(blocker => (
            <li key={blocker}>{blocker}</li>
          ))}
        </ul>
      )}
      {moving && (
        <OnboardingConnectionRow
          name={`Switch to the ${FACTORY_GITHUB_APP_NAME}`}
          icon={<GithubIcon />}
          description={FACTORY_GITHUB_APP_REASON}
          action={<SwitchGithubAppsButton ready={ready} size="md" />}
        />
      )}
      {switchApps.isPending && (
        <Txt as="p" variant="meta" tone="muted" role="status" className="px-3 pb-2">
          Setting up GitHub on the {FACTORY_GITHUB_APP_NAME}…
        </Txt>
      )}
      {switchApps.isError && (
        <div role="alert" className="flex items-center gap-3 px-3 pb-2">
          <Txt as="p" variant="meta" className="text-destructive-foreground min-w-0 flex-1">
            Couldn't set up GitHub on the app: {switchApps.error.message}
          </Txt>
          <Button variant="ghost" size="sm" onClick={() => switchApps.mutate()}>
            Try again
          </Button>
        </div>
      )}
    </>
  );
}

function GithubAppRow({ status }: { status: GithubSwitchStatus }) {
  const connections = status.connections;
  const expired = connections.find(connection => connection.status === 'needs_reauth');
  const accounts = connections
    .filter(connection => connection.status === 'active')
    .map(connection => connection.accountLogin ?? 'GitHub');
  const installed = accounts.length > 0;
  return (
    <OnboardingConnectionRow
      name="GitHub"
      icon={<GithubIcon />}
      description={
        expired && !installed
          ? 'Needs reauthorization.'
          : installed
            ? `${FACTORY_GITHUB_APP_ROLE} Installed on ${accounts.join(', ')}.`
            : FACTORY_GITHUB_APP_ROLE
      }
      tone={expired && !installed ? 'warning' : 'muted'}
      action={
        <ProviderConnectControl
          provider={FACTORY_GITHUB_APP}
          reconnectConnectionId={!installed ? expired?.id : undefined}
          label="Connect GitHub"
          buttonLabel={installed ? 'Add account' : expired ? 'Reconnect' : 'Connect GitHub'}
          variant={installed ? 'ghost' : 'default'}
          size="md"
        />
      }
    />
  );
}
