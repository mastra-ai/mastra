import { useViewport } from '@xyflow/react';
import type { Node } from '@xyflow/react';
import { Badge } from '@/ds/components/Badge';
import { IconFork } from '@/ds/icons/central/IconFork';

export interface WorkflowGraphGroup {
  id: string;
  label: string;
  description: string;
  nodeIds: string[];
}

export function WorkflowGraphGroups({ nodes, groups }: { nodes: Node[]; groups: WorkflowGraphGroup[] }) {
  const { x, y, zoom } = useViewport();
  return (
    <div
      className="pointer-events-none absolute inset-0 z-0 origin-top-left"
      style={{ transform: `translate(${x}px, ${y}px) scale(${zoom})` }}
    >
      {groups.map(group => {
        const members = nodes.flatMap(node => {
          if (!group.nodeIds.includes(node.id) || !node.measured?.width || !node.measured.height) return [];
          return [{ x: node.position.x, y: node.position.y, width: node.measured.width, height: node.measured.height }];
        });
        if (!members.length || members.length !== group.nodeIds.length) return null;
        // 16px around the members, the label row's `px-4`, so the label starts on the members' left edge.
        const left = Math.min(...members.map(node => node.x)) - 16;
        const top = Math.min(...members.map(node => node.y)) - 54;
        const right = Math.max(...members.map(node => node.x + node.width)) + 16;
        const bottom = Math.max(...members.map(node => node.y + node.height)) + 16;
        return (
          <div
            key={group.id}
            className="absolute rounded-xl border border-dashed border-muted-foreground/25 bg-muted-foreground/3"
            style={{ transform: `translate(${left}px, ${top}px)`, width: right - left, height: bottom - top }}
          >
            <div className="flex items-center gap-2 p-4 text-meta text-muted-foreground">
              <Badge size="xs" variant="blue" emphasis="subtle" icon={<IconFork aria-hidden />}>
                {group.label}
              </Badge>
              <span>{group.description}</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}
