import type { WorkspaceChanges } from '@mastra/client-js';
import { useState } from 'react';

import type { RepositoryProviders } from '../tree/change-tree';
import { ChangeTree } from '../tree/change-tree-view';
import { Popover, PopoverContent, PopoverTrigger } from '@/ds/components/Popover';
import { ScrollArea } from '@/ds/components/ScrollArea';
import { IconCodeTree } from '@/ds/icons/central/IconCodeTree';
import { pluralize } from '@/lib/string';

interface JumpToFileProps {
  changes: WorkspaceChanges;
  repositoryProviders?: RepositoryProviders;
  onJump: (path: string) => void;
}

/** The changed files in a popover, for a panel with no room for their tree. */
export function JumpToFile({ changes, repositoryProviders, onJump }: JumpToFileProps) {
  const [open, setOpen] = useState(false);
  const [openFolders, setOpenFolders] = useState<Record<string, boolean>>({});
  const [selectedPath, setSelectedPath] = useState<string>();

  const fileCount = changes.changes.length;
  if (fileCount === 0) return null;

  const jump = (path: string) => {
    setSelectedPath(path);
    setOpen(false);
    onJump(path);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        size="sm"
        variant="ghost"
        tooltip="Jump to file"
        aria-label={`Jump to file, ${pluralize(fileCount, 'file')}`}
      >
        <IconCodeTree />
        <span className="tabular-nums">{fileCount}</span>
      </PopoverTrigger>
      <PopoverContent align="end" padding="flush" className="w-[min(24rem,calc(100vw-1.5rem))]">
        <ScrollArea maxHeight="min(28rem,60vh)">
          <ChangeTree
            changes={changes}
            repositoryProviders={repositoryProviders}
            openFolders={openFolders}
            onFolderOpenChange={(path, folderOpen) => setOpenFolders(previous => ({ ...previous, [path]: folderOpen }))}
            selectedPath={selectedPath}
            onSelect={jump}
          />
        </ScrollArea>
      </PopoverContent>
    </Popover>
  );
}
