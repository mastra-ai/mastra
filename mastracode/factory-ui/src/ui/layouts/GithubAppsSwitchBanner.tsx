import { Button } from '@mastra/playground-ui/components/Button';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { GithubIcon } from '@mastra/playground-ui/icons/GithubIcon';
import { useState } from 'react';
import { Link, useParams } from 'react-router';

import { useGithubSwitchQuery } from '../../hooks/useGithubApps';
import { useGithubStatusQuery } from '../../hooks/useGithubStatus';
import { FACTORY_GITHUB_APP_NAME, FACTORY_GITHUB_APP_REASON } from '../domains/settings/components/GithubAppsSwitch';
import { settingsSectionPath } from '../domains/settings/settingsSections';

const DISMISSED_KEY = 'factory:github-apps-banner-dismissed';

function dismissedThisSession(): boolean {
  try {
    return sessionStorage.getItem(DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * Asks an org admin whose GitHub still runs on the legacy app to switch to the
 * GitHub app on Mastra Connect. "Not now" hides it until the next visit; it stops for
 * good once the org switches. Only those who may switch the org see it.
 */
export function GithubAppsSwitchBanner() {
  const { factoryId } = useParams<{ factoryId: string }>();
  const [dismissed, setDismissed] = useState(dismissedThisSession);
  const status = useGithubStatusQuery().data;
  const onLegacyApp = status?.mode === 'legacy' && status.connected;
  // Only someone who may switch the org gets a switch status back.
  const canSwitch = useGithubSwitchQuery(onLegacyApp && !dismissed).data?.mode === 'legacy';

  if (!factoryId || dismissed || !onLegacyApp || !canSwitch) return null;

  const dismiss = () => {
    try {
      sessionStorage.setItem(DISMISSED_KEY, '1');
    } catch {
      // Without storage it stays hidden until the page reloads.
    }
    setDismissed(true);
  };

  return (
    <div
      role="region"
      aria-label={`Switch GitHub to the ${FACTORY_GITHUB_APP_NAME}`}
      className="border-border bg-card flex shrink-0 flex-wrap items-center gap-x-4 gap-y-3 border-b px-4 py-3"
    >
      <div className="flex min-w-0 flex-1 basis-full items-center gap-3 sm:basis-0">
        <GithubIcon className="size-icon-md shrink-0" aria-hidden />
        <div className="min-w-0 flex-1">
          <Txt as="h2" variant="label" tone="ink">
            Switch GitHub to the {FACTORY_GITHUB_APP_NAME}
          </Txt>
          <Txt as="p" variant="body-sm" tone="muted">
            {FACTORY_GITHUB_APP_REASON}
          </Txt>
        </div>
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-2">
        <Button variant="ghost" size="sm" onClick={dismiss}>
          Not now
        </Button>
        <Button variant="primary" size="sm" render={<Link to={settingsSectionPath(factoryId, 'repositories')} />}>
          Set up the app
        </Button>
      </div>
    </div>
  );
}
