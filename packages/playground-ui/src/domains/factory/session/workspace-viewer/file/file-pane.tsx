import type { WorkspaceViewerData } from '@mastra/react/hooks/factory';

import { CenteredNote } from '../centered';
import type { WorkspaceViewerState } from '../use-workspace-viewer-state';
import { FileView } from './file-view';

/** The file on screen. */
export function FilePane({
  state: { filePath },
  data: { file, patches },
}: {
  state: WorkspaceViewerState;
  data: WorkspaceViewerData;
}) {
  if (filePath === undefined) return <CenteredNote>No file open</CenteredNote>;
  const diffs = patches.status === 'ready' ? patches.value.patches : {};
  return <FileView path={filePath} file={file} patch={Object.hasOwn(diffs, filePath) ? diffs[filePath] : undefined} />;
}
