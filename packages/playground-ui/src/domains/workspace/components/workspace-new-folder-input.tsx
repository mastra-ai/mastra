import { useRef } from 'react';
import { joinPath, trimEdgeSlashes } from '../path';
import type { WorkspaceTreeCreateDirectoryHandler } from './use-workspace-context';
import { TreeIcon } from '@/ds/components/Tree/tree-icon';
import { FolderIcon } from '@/ds/icons/FolderIcon';
import { passwordManagerOptOutProps } from '@/ds/primitives/password-manager-autofill';

export interface WorkspaceNewFolderInputProps {
  /** The folder the new one goes in. */
  parent: string;
  onCreateDirectory: WorkspaceTreeCreateDirectoryHandler;
  /** Called once the folder is created, or when the user leaves the field empty or presses Escape. */
  onDone: () => void;
}

/** The inline field naming a new folder; a failed create keeps it open to retry or cancel. */
export function WorkspaceNewFolderInput({ parent, onCreateDirectory, onDone }: WorkspaceNewFolderInputProps) {
  // Enter blurs nothing, so the blur that follows a submit must not submit again.
  const submitted = useRef(false);

  const submit = async (value: string) => {
    const name = trimEdgeSlashes(value.trim());
    if (submitted.current) return;
    if (!name) return onDone();
    submitted.current = true;
    try {
      await onCreateDirectory(joinPath(parent, name), parent);
    } catch {
      // The host reports the failure.
      submitted.current = false;
      return;
    }
    onDone();
  };

  return (
    <>
      <TreeIcon>
        <FolderIcon tone="muted" />
      </TreeIcon>
      <input
        type="text"
        aria-label="Folder name"
        placeholder="Folder name"
        autoFocus
        onKeyDown={event => {
          if (event.key === 'Enter') {
            event.preventDefault();
            void submit(event.currentTarget.value);
          } else if (event.key === 'Escape') {
            event.preventDefault();
            onDone();
          }
        }}
        onBlur={event => void submit(event.currentTarget.value)}
        {...passwordManagerOptOutProps}
        className="min-w-0 flex-1 border-none bg-transparent text-caption zoom-safe-text text-foreground outline-hidden placeholder:text-muted-foreground"
      />
    </>
  );
}
