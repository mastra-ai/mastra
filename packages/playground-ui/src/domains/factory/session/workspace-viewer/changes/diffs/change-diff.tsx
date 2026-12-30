import type { WorkspaceChange, WorkspacePatchOmission } from '@mastra/client-js';
import type { Ref } from 'react';

import { ChangeStatusIcon } from '../change-status-icon';
import type { DiffLayout } from '../use-diff-layout';
import { FileLineSummary } from './file-line-summary';
import { hasTextChanges } from './has-text-changes';
import { CodeDiff } from '@/ds/components/CodeDiff';

const PERMISSION_CHANGE = /^old mode /m;

interface ChangeDiffProps {
  change: WorkspaceChange;
  patch?: string;
  omission?: WorkspacePatchOmission;
  layout: DiffLayout;
  ref: Ref<HTMLDivElement>;
}

export function ChangeDiff({ change, patch, omission, layout, ref }: ChangeDiffProps) {
  const header = {
    path: change.path,
    previousPath: change.previousPath,
    icon: <ChangeStatusIcon status={change.status} />,
    meta: <FileLineSummary change={change} patch={patch} omission={omission} />,
  };

  const showsPatch = patch !== undefined && (hasTextChanges(change) || PERMISSION_CHANGE.test(patch));
  if (!showsPatch) return <CodeDiff ref={ref} header={header} />;
  return <CodeDiff ref={ref} header={header} patch={patch} layout={layout} overflow="scroll" />;
}
