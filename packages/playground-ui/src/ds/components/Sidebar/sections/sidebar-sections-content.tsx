import { useId, useRef, useState } from 'react';
import { SidebarCustomizeDialog } from './sidebar-customize-dialog';
import {
  applySidebarLayout,
  emptySidebarLayout,
  serializeSidebarLayout,
  sidebarGroupLinks,
  storedSidebarLayoutSchema,
  visibilityOnly,
} from './sidebar-layout';
import { SidebarLayoutSection } from './sidebar-layout-section';
import type { SidebarSectionsProps } from './sidebar-sections';
import { useLocalStorageState } from '@/hooks/use-local-storage-state';

export function SidebarSectionsContent({
  sections,
  isActive,
  className,
  visibilityStorageKey,
  customizable,
  reorderable = false,
}: SidebarSectionsProps & { visibilityStorageKey: string }) {
  const canCustomize = reorderable || (customizable ?? hasOptionalLinks(sections));
  const baseId = useId();
  const [customizeOpen, setCustomizeOpen] = useState(false);
  // `null` here is the Dialog's `finalFocus` contract.
  const customizeReturnFocusRef = useRef<HTMLElement | null>(null);
  const navRef = useRef<HTMLElement>(undefined);
  const [storedLayout, setLayout] = useLocalStorageState({
    initialKey: visibilityStorageKey,
    defaultValue: emptySidebarLayout,
    schema: storedSidebarLayoutSchema,
    serialize: serializeSidebarLayout,
  });
  // A sidebar people can't customize ignores anything saved earlier, so nothing stays hidden with no way back.
  const layout = !canCustomize
    ? emptySidebarLayout
    : reorderable
      ? storedLayout
      : visibilityOnly({ layout: storedLayout, sections });
  const linkCounts = new Map(
    sections.map(section => [section.key, section.links.length + (section.moreLinks?.length ?? 0)]),
  );
  // A group the layout emptied (its links hidden or moved away) leaves no bare heading behind.
  const groups = applySidebarLayout(sections, layout).filter(group => {
    const { inline, hasMoreRow } = sidebarGroupLinks({ group, isActive });
    const emptyByDesign = group.links.length === 0 && !group.custom && linkCounts.get(group.key) === 0;
    return emptyByDesign || inline.length > 0 || hasMoreRow;
  });
  // More is the only way into Customize sidebar, so a customizable sidebar keeps it on its last group even with
  // nothing folded. Other sidebars show More only when it holds links.
  const anyMoreRow = groups.some(group => sidebarGroupLinks({ group, isActive }).hasMoreRow);

  function openCustomize(returnFocusTo: HTMLElement | undefined) {
    customizeReturnFocusRef.current = returnFocusTo ?? null;
    navRef.current = returnFocusTo?.closest('nav') ?? undefined;
    setCustomizeOpen(true);
  }

  function changeCustomizeOpen(open: boolean) {
    // Hiding links can move the More row that opened the dialog to another group; focus the one that's there now.
    if (!open && !customizeReturnFocusRef.current?.isConnected) {
      customizeReturnFocusRef.current = navRef.current?.querySelector<HTMLElement>('button[aria-label="More"]') ?? null;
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
          withMoreRow={canCustomize && !anyMoreRow && index === groups.length - 1}
          onCustomize={canCustomize ? openCustomize : undefined}
        />
      ))}
      {canCustomize ? (
        <SidebarCustomizeDialog
          open={customizeOpen}
          onOpenChange={changeCustomizeOpen}
          returnFocusRef={customizeReturnFocusRef}
          sections={sections}
          layout={layout}
          reorderable={reorderable}
          onLayoutChange={setLayout}
        />
      ) : null}
    </>
  );
}

/** Sidebars with `moreLinks` offered Customize sidebar before `customizable` existed, so leaving it unset keeps that. */
function hasOptionalLinks(sections: SidebarSectionsProps['sections']) {
  return sections.some(section => (section.moreLinks?.length ?? 0) > 0);
}
