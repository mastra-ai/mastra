import { useState } from 'react';

import { setDiffLayout, useDiffLayout } from './changes/use-diff-layout';
import type { DiffLayout } from './changes/use-diff-layout';
import type { WorkspaceView } from './use-workspace-viewer-state';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import type { DropdownMenuRadioOption } from '@/ds/components/DropdownMenu';
import { IconArrowRotateClockwise } from '@/ds/icons/central/IconArrowRotateClockwise';
import { IconDotGrid1x3Horizontal } from '@/ds/icons/central/IconDotGrid1x3Horizontal';
import { IconEyeOpen } from '@/ds/icons/central/IconEyeOpen';
import { IconEyeSlash } from '@/ds/icons/central/IconEyeSlash';
import { IconLayoutColumn } from '@/ds/icons/central/IconLayoutColumn';
import { IconSquareBehindSquare1 } from '@/ds/icons/central/IconSquareBehindSquare1';
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard';

const DIFF_LAYOUT_OPTIONS = [
  { value: 'unified', label: 'Unified' },
  { value: 'split', label: 'Split' },
] as const satisfies readonly DropdownMenuRadioOption<DiffLayout>[];

interface ViewerMenuProps {
  view: WorkspaceView;
  showHidden: boolean;
  onShowHiddenChange: (showHidden: boolean) => void;
  /** The text of the file on screen. */
  fileContent?: string;
  /** What is on screen is being read again. */
  refreshing: boolean;
  onRefresh: () => void;
}

export function ViewerMenu({
  view,
  showHidden,
  onShowHiddenChange,
  fileContent,
  refreshing,
  onRefresh,
}: ViewerMenuProps) {
  const [open, setOpen] = useState(false);
  const { copyToClipboard } = useCopyToClipboard({ copyMessage: 'Copied file contents' });
  const diffLayout = useDiffLayout();

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenu.Trigger variant="ghost" size="icon-sm" tooltip="View options" aria-label="View options">
        <IconDotGrid1x3Horizontal />
      </DropdownMenu.Trigger>
      <DropdownMenu.Content align="end">
        {view === 'changes' ? (
          <DropdownMenu.RadioSub
            label="Diff layout"
            icon={<IconLayoutColumn aria-hidden />}
            options={DIFF_LAYOUT_OPTIONS}
            value={diffLayout}
            onValueChange={layout => {
              setOpen(false);
              setDiffLayout(layout);
            }}
          />
        ) : (
          <>
            {fileContent === undefined ? null : (
              <DropdownMenu.Item onClick={() => copyToClipboard(fileContent)}>
                <IconSquareBehindSquare1 aria-hidden />
                <span>Copy file contents</span>
              </DropdownMenu.Item>
            )}
            <DropdownMenu.Item onClick={() => onShowHiddenChange(!showHidden)}>
              {showHidden ? <IconEyeSlash aria-hidden /> : <IconEyeOpen aria-hidden />}
              <span>{showHidden ? 'Hide hidden files' : 'Show hidden files'}</span>
            </DropdownMenu.Item>
          </>
        )}
        <DropdownMenu.Item onClick={onRefresh} disabled={refreshing}>
          <IconArrowRotateClockwise aria-hidden />
          <span>{refreshing ? 'Refreshing…' : 'Refresh'}</span>
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}
