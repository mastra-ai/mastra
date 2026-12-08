import { Button } from '@mastra/playground-ui/components/Button';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { Power } from 'lucide-react';

import type { WorkspaceUnavailableReason } from '@internal/factory-contract';
import { useStartSessionSandbox } from '../../workspaces/hooks/useStartSessionSandbox';

const MESSAGES: Record<WorkspaceUnavailableReason, string> = {
  // Also sent for a session that ran before but has no stored VM id, or a
  // sandbox this server holds but hasn't started, so it claims no history.
  'not-started': "This workspace isn't open right now.",
  // Wake's result depends on the host: a sandbox configured with reattach 'required' retries the stored id.
  gone: 'The sandbox no longer exists.',
  unsupported: "This server can't read the sandbox until the workspace is opened here.",
  'attach-failed': "Couldn't connect to the sandbox.",
  unreadable: "Git couldn't read this checkout.",
};

/**
 * No reason comes from a server that predates the field, where
 * `available: false` meant the sandbox wasn't running in that process, or
 * for a path that names no Factory session. Both keep the wording they had
 * before reasons existed.
 */
const NO_REASON_MESSAGE = "The sandbox isn't running.";

/**
 * Shown when a session's workspace couldn't be read: says why, and offers to
 * start the sandbox when starting it can help. A checkout git couldn't read
 * gets no button, since its sandbox is already running.
 */
export function WakeSandbox({ workspacePath, reason }: { workspacePath: string; reason?: WorkspaceUnavailableReason }) {
  const start = useStartSessionSandbox(workspacePath);
  return (
    <div className="flex flex-col items-center gap-2">
      <Txt as="span" variant="caption" tone="muted">
        {reason ? MESSAGES[reason] : NO_REASON_MESSAGE}
      </Txt>
      {reason === 'unreadable' ? null : (
        <Button size="sm" onClick={() => start.mutate()} icon={<Power />} loading={start.isPending}>
          Wake sandbox
        </Button>
      )}
      {start.error ? (
        <Txt as="span" variant="caption" className="text-destructive-foreground">
          {start.error.message}
        </Txt>
      ) : null}
    </div>
  );
}
