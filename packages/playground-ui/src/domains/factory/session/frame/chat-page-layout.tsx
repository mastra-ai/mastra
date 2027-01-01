import { useContext } from 'react';
import type { ReactNode } from 'react';
import { reservedSpaceClass } from '../thread/workspace-viewer/layout';
import { chatHeaderStyle, headerCapsuleClass } from './chat-page-header';
import { useSidebarHeaderSlots } from './use-sidebar-header-slots';
import { WorkspacePanelContext } from './workspace-panel-context';
import { Header } from '@/ds/components/Header';

import { PageLayout } from '@/ds/components/PageLayout';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/lib/utils';

interface ChatPageLayoutProps {
  title?: ReactNode;
  titleMenu?: ReactNode;
  headerCenter?: ReactNode;
  headerActions?: ReactNode;
  dockActions?: (actions: ReactNode) => ReactNode;
  children: ReactNode;
}

export function ChatPageLayout({
  title,
  titleMenu,
  headerCenter,
  headerActions,
  dockActions,
  children,
}: ChatPageLayoutProps) {
  const slots = useSidebarHeaderSlots({
    breadcrumbs: title ? (
      <div className="flex h-control-sm min-w-0 items-center gap-0.5">
        <Txt as="h1" variant="label" tone="ink" truncate className="mx-3 min-w-0">
          {title}
        </Txt>
        {titleMenu}
      </div>
    ) : undefined,
  });
  const hasHeader = Boolean(slots.breadcrumbs || headerActions);
  const dock = headerActions && dockActions ? dockActions(headerActions) : undefined;
  const panel = useContext(WorkspacePanelContext);
  const covered = Boolean(panel?.docked) && panel?.cardSize === 'expanded';
  const headerPartClass = cn(
    'flex min-w-0 items-center transition-opacity duration-(--duration-fast) motion-reduce:transition-none',
    covered && 'opacity-0',
  );

  return (
    <div className="relative flex h-full min-h-0 flex-col" style={hasHeader ? chatHeaderStyle : undefined}>
      {hasHeader ? (
        // Spans the page, unpadded: the docked card sizes itself in this layer's `cq` units.
        <div className="[container-type:size] pointer-events-none absolute inset-0 z-20">
          <div
            data-slot="chat-page-header"
            className={cn(
              'grid items-center gap-x-2 ps-3 pt-(--chat-header-top)',
              reservedSpaceClass.header,
              // Equal side tracks keep the center on the row's midline; each fits one capsule, so the center shrinks first.
              headerCenter
                ? 'grid-cols-[minmax(calc(var(--spacing-control-sm)+--spacing(1)),1fr)_auto_minmax(calc(var(--spacing-control-sm)+--spacing(1)),1fr)]'
                : 'grid-cols-[minmax(0,1fr)_auto]',
            )}
          >
            <Header border={false} layout="subgrid" className={dock ? 'col-[1/-2]' : 'col-span-full'}>
              {/* One shape with or without the center, so the actions keep their state when the stage bar arrives. */}
              <div inert={covered} className={cn('@container', headerPartClass)}>
                {slots.breadcrumbs && (
                  // Squeezed to an unreadable stub, a title says nothing: it steps aside for the center.
                  <div className={cn(headerCapsuleClass, headerCenter && '@max-[4.5rem]:hidden')}>
                    {slots.breadcrumbs}
                  </div>
                )}
              </div>
              {headerCenter ? (
                <div inert={covered} className={headerPartClass}>
                  {headerCenter}
                </div>
              ) : null}
              {dock ? null : (
                <div className="flex min-w-0 justify-end">
                  {headerActions && <div className={cn(headerCapsuleClass, 'shrink-0')}>{headerActions}</div>}
                </div>
              )}
            </Header>
            {dock}
          </div>
        </div>
      ) : null}
      <div inert={covered} className="contents">
        <PageLayout variant="page" body="fixed">
          {children}
        </PageLayout>
      </div>
    </div>
  );
}
