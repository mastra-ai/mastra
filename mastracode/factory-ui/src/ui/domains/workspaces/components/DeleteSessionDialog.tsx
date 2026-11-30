import { DeleteSessionDialog as SharedDeleteSessionDialog } from '@mastra/playground-ui/domains/factory';

import type { SessionListRow } from '../services/sessionRows';

/** The shared delete dialog, with Factory's copy for workspaces and user sessions. */
export function DeleteSessionDialog({
  row,
  pending,
  onCancel,
  onConfirm,
}: {
  row: SessionListRow;
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const factorySession = row.origin === 'factory';
  return (
    <SharedDeleteSessionDialog
      name={row.name}
      title={factorySession ? 'Delete workspace?' : 'Delete session?'}
      ariaLabel={factorySession ? 'Delete workspace' : 'Delete user session'}
      description={
        factorySession ? (
          <>
            This deletes the <span className="text-foreground">{row.session.branch}</span> checkout and its uncommitted
            changes. This can’t be undone. Threads from this workspace are kept.
          </>
        ) : (
          <>
            This deletes the <span className="text-foreground">{row.name}</span> session and its checkout with any
            uncommitted changes. This can’t be undone. Its conversation is kept.
          </>
        )
      }
      pending={pending}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
