import { useId, useRef, useState } from 'react';
import { SidebarCustomizeDialog } from './sidebar-customize-dialog';
import {
  applySidebarLayout,
  emptySidebarLayout,
  serializeSidebarLayout,
  setLinkPlacement,
  sidebarGroupLinks,
  storedSidebarLayoutSchema,
} from './sidebar-layout';
import { SidebarLayoutSection } from './sidebar-layout-section';
import type { SidebarSectionsProps } from './sidebar-sections';
import { useLocalStorageState } from '@/hooks/use-local-storage-state';

export function SidebarSectionsContent({
  sections,
  isActive,
  className,
  visibilityStorageKey,
}: SidebarSectionsProps & { visibilityStorageKey: string }) {
  const baseId = useId();
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const customizeReturnFocusRef = useRef<HTMLElement | null>(null);
  const customizeFallbackRef = useRef<() => HTMLElement | null>(() => null);
  const [layout, setLayout] = useLocalStorageState({
    initialKey: visibilityStorageKey,
    defaultValue: emptySidebarLayout,
    schema: storedSidebarLayoutSchema,
    serialize: serializeSidebarLayout,
  });
  const linkCounts = new Map(
    sections.map(section => [section.key, section.links.length + (section.moreLinks?.length ?? 0)]),
  );
  // A group the layout emptied (its links hidden or moved away) leaves no bare heading behind.
  const groups = applySidebarLayout(sections, layout).filter(group => {
    const { inline, hasMoreRow } = sidebarGroupLinks({ group, isActive });
    const emptyByDesign = group.links.length === 0 && !group.custom && linkCounts.get(group.key) === 0;
    return emptyByDesign || inline.length > 0 || hasMoreRow;
  });

  function openCustomize(returnFocusTo: HTMLElement | null) {
    customizeReturnFocusRef.current = returnFocusTo;
    // The link opened from may be hidden while the dialog is open; its group's More row takes the focus back then.
    const group = returnFocusTo?.closest('section');
    customizeFallbackRef.current = () =>
      group?.querySelector<HTMLElement>('button[aria-label="More"]') ?? group?.querySelector<HTMLElement>('a') ?? null;
    setCustomizeOpen(true);
  }

  function changeCustomizeOpen(open: boolean) {
    if (!open && !customizeReturnFocusRef.current?.isConnected) {
      customizeReturnFocusRef.current = customizeFallbackRef.current();
    }
    setCustomizeOpen(open);
  }

  return (
    <>
      {groups.map((group, index) => (
        <SidebarLayoutSection
          key={group.key}
          group={group}
          isFirst={index === 0}
          headerId={group.title ? `${baseId}-${group.key}` : undefined}
          className={className}
          isActive={isActive}
          onPlacementChange={(id, placement) =>
            setLayout(current => setLinkPlacement({ layout: current, id, placement }))
          }
          onCustomize={openCustomize}
        />
      ))}
      <SidebarCustomizeDialog
        open={customizeOpen}
        onOpenChange={changeCustomizeOpen}
        returnFocusRef={customizeReturnFocusRef}
        sections={sections}
        layout={layout}
        onLayoutChange={setLayout}
      />
    </>
  );
}
