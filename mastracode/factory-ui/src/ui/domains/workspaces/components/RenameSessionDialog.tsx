import { RenameSessionDialog as SharedRenameSessionDialog } from '@mastra/playground-ui/domains/factory';

import { useRenameSession } from '../hooks/useRenameSession';

/** The shared rename dialog, saving through Factory's session rename route. */
export function RenameSessionDialog({
  factoryId,
  sessionId,
  name,
  onClose,
}: {
  factoryId: string;
  sessionId: string;
  name: string;
  onClose: () => void;
}) {
  const { mutateAsync } = useRenameSession(factoryId, sessionId);
  return <SharedRenameSessionDialog name={name} onRename={mutateAsync} onClose={onClose} />;
}
