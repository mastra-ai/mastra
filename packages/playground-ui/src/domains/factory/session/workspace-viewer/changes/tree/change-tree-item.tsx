import { splitPath } from '../../../frame/workspace-section/changes-overview';
import { treeRowContainmentClass } from '../../../thread/workspace-viewer/layout';
import { ChangeCounts } from '../change-counts';
import { ChangeStatusIcon } from '../change-status-icon';
import type { ChangeTreeNode } from './change-tree';
import { Tree } from '@/ds/components/Tree';
import { Txt } from '@/ds/components/Txt';
import { IconFolder1 } from '@/ds/icons/central/IconFolder1';
import { IconFolderOpen } from '@/ds/icons/central/IconFolderOpen';

export interface ChangeTreeFolderState {
  openFolders: Readonly<Record<string, boolean>>;
  onFolderOpenChange: (path: string, open: boolean) => void;
}

function renamedFrom(node: ChangeTreeNode) {
  const previousPath = node.change?.previousPath;
  if (!previousPath) return undefined;
  const { name } = splitPath(previousPath);
  return name === node.name ? undefined : name;
}

export function ChangeTreeItem({
  node,
  openFolders,
  onFolderOpenChange,
}: ChangeTreeFolderState & { node: ChangeTreeNode }) {
  if (!node.change) {
    const isOpen = openFolders[node.path] ?? true;
    return (
      <Tree.Folder
        className={treeRowContainmentClass}
        open={isOpen}
        onOpenChange={(open: boolean) => onFolderOpenChange(node.path, open)}
      >
        <Tree.FolderTrigger>
          <Tree.Icon tone="muted">{isOpen ? <IconFolderOpen /> : <IconFolder1 />}</Tree.Icon>
          <Txt as="span" variant="caption" tone="muted" truncate>
            {node.name}
          </Txt>
        </Tree.FolderTrigger>
        <Tree.FolderContent>
          {node.children.map(child => (
            <ChangeTreeItem
              key={child.path}
              node={child}
              openFolders={openFolders}
              onFolderOpenChange={onFolderOpenChange}
            />
          ))}
        </Tree.FolderContent>
      </Tree.Folder>
    );
  }

  const previousName = renamedFrom(node);
  return (
    <Tree.File id={node.change.path} className={treeRowContainmentClass}>
      <Tree.Icon>
        <ChangeStatusIcon status={node.change.status} />
      </Tree.Icon>
      <Tree.Label>{previousName ? `${previousName} → ${node.name}` : node.name}</Tree.Label>
      <span className="ml-auto shrink-0">
        <ChangeCounts {...node.change} />
      </span>
    </Tree.File>
  );
}
