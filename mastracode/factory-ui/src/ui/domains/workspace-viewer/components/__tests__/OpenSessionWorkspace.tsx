import { SessionWorkspace } from '../SessionWorkspace';
import type { SessionWorkspaceProps } from '../SessionWorkspace';

const ignoreSize = () => {};

/** A session's workspace in an open panel that may read its changes. */
export function OpenSessionWorkspace(
  props: Pick<SessionWorkspaceProps, 'workspacePath'> & Partial<SessionWorkspaceProps>,
) {
  return <SessionWorkspace visible readsChanges onSizeChange={ignoreSize} {...props} />;
}
