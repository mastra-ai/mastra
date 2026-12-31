import type { ReactNode } from 'react';
import { dockPositionClass, reservedSpaceClass } from '../thread/workspace-viewer/layout';

import { useWorkspacePanel } from './use-workspace-panel';
import { workspacePanelKey } from './workspace-panel-context';
import { WorkspacePanelDockCard } from './workspace-panel-dock-card';
import { cn } from '@/lib/utils';

function measureCapsule(capsule: HTMLDivElement) {
  const dock = capsule.parentElement;
  if (!dock) return;
  const observer = new ResizeObserver(() =>
    dock.style.setProperty('--dock-actions-reserve', `calc(${capsule.offsetWidth}px + var(--dock-overhang))`),
  );
  observer.observe(capsule);
  return () => observer.disconnect();
}

export function WorkspacePanelDock({ children }: { children: ReactNode }) {
  const panel = useWorkspacePanel();
  const Dock = panel.hasContent ? 'aside' : 'div';

  return (
    <Dock
      aria-label={panel.hasContent ? 'Session panel' : undefined}
      className={cn(
        'flex justify-self-end',
        '[--capsule-height:calc(var(--spacing-control-sm)+--spacing(1))] [--dock-overhang:--spacing(1)]',
        reservedSpaceClass.dock,
        dockPositionClass,
      )}
    >
      <div
        ref={measureCapsule}
        className="pointer-events-auto relative z-1 flex items-center gap-0.5 p-0.5 empty:hidden"
      >
        {children}
      </div>
      {panel.hasContent && <WorkspacePanelDockCard key={workspacePanelKey(panel)} />}
    </Dock>
  );
}
