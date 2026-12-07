import { Button } from '@mastra/playground-ui/components/Button';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { Power } from 'lucide-react';

import type { WorkspaceUnavailableReason } from '@internal/factory-contract';
import { useStartSessionSandbox } from '../../workspaces/hooks/useStartSessionSandbox';

const MESSAGES: Record<WorkspaceUnavailableReason, string> = {
  'not-started': "The sandbox isn't running.",
  gone: 'The sandbox no longer exists. Waking it starts a new one.',
  unsupported: "This server can't read the sandbox until it runs here.",
  'attach-failed': "Couldn't connect to the sandbox.",
};

/**
 * Shown when the server couldn't reach the session's sandbox: says why, and
 * starts the sandbox on request. A server that predates `reason` sends none,
 * and there it always meant the sandbox wasn't running in that process.
 */
export function WakeSandbox({
  workspacePath,
  reason = 'not-started',
}: {
  workspacePath: string;
  reason?: WorkspaceUnavailableReason;
}) {
  const start = useStartSessionSandbox(workspacePath);
  return (
    <div className="flex flex-col items-center gap-2">
      <Txt as="span" variant="caption" tone="muted">
        {MESSAGES[reason]}
      </Txt>
      <Button size="sm" onClick={() => start.mutate()} icon={<Power />} loading={start.isPending}>
        Wake sandbox
      </Button>
      {start.error ? (
        <Txt as="span" variant="caption" className="text-destructive-foreground">
          {start.error.message}
        </Txt>
      ) : null}
    </div>
  );
}
