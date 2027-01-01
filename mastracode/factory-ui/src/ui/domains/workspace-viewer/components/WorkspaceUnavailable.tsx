import { Button } from '@mastra/playground-ui/components/Button';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { IconArrowRotateCounterClockwise } from '@mastra/playground-ui/icons/central/IconArrowRotateCounterClockwise';
import { Power } from 'lucide-react';

import type { WorkspaceUnavailableReason } from '@internal/factory-contract';
import { useRetryWorkspaceRead } from '../../workspaces/hooks/useRetryWorkspaceRead';
import { useStartSessionSandbox } from '../../workspaces/hooks/useStartSessionSandbox';

type Action = { kind: 'start'; label: string } | { kind: 'retry' };

const WAKE: Action = { kind: 'start', label: 'Wake sandbox' };
const START_NEW: Action = { kind: 'start', label: 'Start a new sandbox' };
const RETRY: Action = { kind: 'retry' };

const UNAVAILABLE: Record<WorkspaceUnavailableReason, { message: string; action?: Action }> = {
  // Also sent for a session that ran before but has no stored VM id, or a
  // sandbox this server holds but hasn't started.
  'not-started': { message: "The sandbox isn't running.", action: WAKE },
  // Docker, local and callback sandboxes can't be read without starting them here, and may be running.
  unsupported: { message: 'Wake the sandbox to read its files.', action: WAKE },
  // The sandbox may be up, and each read attaches again, so reading comes before starting.
  'attach-failed': { message: "Couldn't reach the sandbox.", action: RETRY },
  // Starting provisions a new VM, unless the host requires reattaching: then it fails and shows why.
  gone: { message: 'The sandbox no longer exists.', action: START_NEW },
  // The sandbox is running and git failed, so no action here can help.
  unreadable: { message: "Git couldn't read this workspace." },
};

/** A server that predates `reason` sent `available: false` only for a sandbox that wasn't running. */
const NO_REASON = UNAVAILABLE['not-started'];

/** Shown when a session's workspace couldn't be read: says why, and offers the action that can help. */
export function WorkspaceUnavailable({
  workspacePath,
  reason,
  onAction,
}: {
  workspacePath: string;
  reason?: WorkspaceUnavailableReason;
  /** The user asked for the workspace, so what was left unread to not wake its sandbox may be read. */
  onAction: () => void;
}) {
  const { message, action } = reason ? UNAVAILABLE[reason] : NO_REASON;
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-center gap-2">
      <Txt as="span" variant="caption" tone="muted">
        {message}
      </Txt>
      {action?.kind === 'start' ? (
        <StartSandboxButton workspacePath={workspacePath} label={action.label} onAction={onAction} />
      ) : null}
      {action?.kind === 'retry' ? <RetryReadButton workspacePath={workspacePath} onAction={onAction} /> : null}
    </div>
  );
}

function StartSandboxButton({
  workspacePath,
  label,
  onAction,
}: {
  workspacePath: string;
  label: string;
  onAction: () => void;
}) {
  const start = useStartSessionSandbox(workspacePath);
  return (
    <>
      <Button
        size="sm"
        onClick={() => start.mutate(undefined, { onSuccess: onAction })}
        icon={<Power />}
        loading={start.isPending}
      >
        {label}
      </Button>
      {start.error ? (
        <Txt as="span" variant="caption" tone="destructive" wrap="anywhere" className="basis-full">
          {start.error.message}
        </Txt>
      ) : null}
    </>
  );
}

function RetryReadButton({ workspacePath, onAction }: { workspacePath: string; onAction: () => void }) {
  const retry = useRetryWorkspaceRead(workspacePath);
  const readAgain = () => {
    onAction();
    retry.mutate();
  };
  return (
    <Button size="sm" onClick={readAgain} icon={<IconArrowRotateCounterClockwise />} loading={retry.isPending}>
      Try again
    </Button>
  );
}
