import type { IntakeRefreshResponse } from '@mastra/client-js';
import { useState } from 'react';

import { Button } from '@/ds/components/Button';
import { toast } from '@/ds/components/Toaster';
import { IconArrowRotateClockwise } from '@/ds/icons/central/IconArrowRotateClockwise';

const INTEGRATION_NAMES: Record<string, string> = {
  github: 'GitHub',
  gitlab: 'GitLab',
  'incident-io': 'incident.io',
  jira: 'Jira',
  linear: 'Linear',
  vanta: 'Vanta',
};

function announce({ integrations }: IntakeRefreshResponse) {
  if (integrations.length === 0) {
    toast.info('No intake source can be refreshed yet');
    return;
  }
  const failed = integrations.flatMap(entry =>
    entry.status === 'failed' ? [INTEGRATION_NAMES[entry.integrationId] ?? entry.integrationId] : [],
  );
  const itemFailures = integrations.reduce(
    (count, entry) => count + (entry.status === 'refreshed' ? entry.summary.failed : 0),
    0,
  );
  if (failed.length > 0) toast.error(`Couldn't refresh ${failed.join(', ')}`);
  else if (itemFailures > 0) toast.warning(`Intake refreshed, but ${itemFailures} item(s) couldn't be read`);
  else toast.success('Intake refreshed');
}

/**
 * Re-reads the project's intake sources now, for when an event was dropped. One refresh at a time: the button loads
 * until every integration has finished. Without `refresh`, while the board loads, it is disabled.
 */
export function RefreshIntakeButton({ refresh }: { refresh?: () => Promise<IntakeRefreshResponse> }) {
  const [pending, setPending] = useState(false);
  const onClick = async () => {
    if (!refresh) return;
    setPending(true);
    try {
      announce(await refresh());
    } catch (error) {
      toast.error((error instanceof Error && error.message) || "Couldn't refresh intake");
    } finally {
      setPending(false);
    }
  };
  return (
    <Button
      variant="default"
      size="icon-sm"
      aria-label="Refresh intake"
      tooltip="Refresh intake"
      disabled={!refresh}
      loading={pending}
      onClick={() => void onClick()}
    >
      <IconArrowRotateClockwise aria-hidden />
    </Button>
  );
}
