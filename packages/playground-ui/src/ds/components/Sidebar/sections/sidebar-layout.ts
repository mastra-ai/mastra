import { z } from 'zod/v4';
import type { SidebarLink } from '../nav/sidebar-nav-link';
import type { SidebarSection } from './sidebar-sections';
import {
  getDefaultPlacement,
  getSidebarVisibilityKey,
  placementsSchema,
  sidebarLinkPlacements,
} from './sidebar-visibility';
import type { SidebarLinkPlacement } from './sidebar-visibility';

/** One person's arrangement of a sidebar: where each link sits, in what order, and the groups they added. */
export type SidebarLayout = {
  /** By link id: shown, folded into More, or never shown. */
  placements: Record<string, SidebarLinkPlacement>;
  /** By group key, the link ids in that group, in order. A group not listed keeps its links' default order. */
  linkOrder: Record<string, string[]>;
  /** Group keys in order. Unset until a group is moved. */
  groupOrder?: string[];
  /** Groups the person added, in the order they were added. */
  customGroups: { key: string; title: string }[];
};

export const emptySidebarLayout: SidebarLayout = { placements: {}, linkOrder: {}, customGroups: [] };

const layoutSchema = z.object({
  version: z.literal(2),
  placements: z.record(z.string(), z.enum(sidebarLinkPlacements)),
  linkOrder: z.record(z.string(), z.array(z.string())),
  groupOrder: z.array(z.string()).optional(),
  customGroups: z.array(z.object({ key: z.string(), title: z.string() })),
});

/** Reads what's stored: this layout, or the placements-only record saved before links could move. */
export const storedSidebarLayoutSchema = z.union([
  layoutSchema.transform(({ version: _version, ...layout }): SidebarLayout => layout),
  placementsSchema.transform((placements): SidebarLayout => ({ ...emptySidebarLayout, placements })),
]);

export function serializeSidebarLayout(layout: SidebarLayout) {
  return JSON.stringify({ version: 2, ...layout });
}

/** A link in place: which group it came from, so its id survives a move, and where it shows. */
export type SidebarLayoutLink = {
  id: string;
  link: SidebarLink;
  placement: SidebarLinkPlacement;
  /** It came in `moreLinks`, so by default it may sit in More. */
  optional: boolean;
};

export type SidebarLayoutGroup = Omit<SidebarSection, 'links' | 'moreLinks'> & {
  /** Added by the person, so it can be renamed and deleted. */
  custom: boolean;
  links: SidebarLayoutLink[];
};

function linksOf(section: SidebarSection, layout: SidebarLayout): SidebarLayoutLink[] {
  const moreLinks = section.moreLinks ?? [];
  return [
    ...section.links.map(link => ({ link, optional: false, fallback: 'sidebar' as const })),
    ...moreLinks.map(link => ({ link, optional: true, fallback: getDefaultPlacement(link, moreLinks.length) })),
  ].map(({ link, optional, fallback }) => {
    const id = getSidebarVisibilityKey(section.key, link);
    return { id, link, optional, placement: layout.placements[id] ?? fallback };
  });
}

/** The sections as this person arranged them. Links and groups the app added since keep their default places. */
export function applySidebarLayout(sections: SidebarSection[], layout: SidebarLayout): SidebarLayoutGroup[] {
  const builtIn = sections.map(section => ({ section, links: linksOf(section, layout) }));
  const linkById = new Map(builtIn.flatMap(({ links }) => links.map(link => [link.id, link] as const)));
  const groupKeys = new Set([...sections.map(section => section.key), ...layout.customGroups.map(group => group.key)]);

  const placed = new Set<string>();
  const ordered = new Map<string, SidebarLayoutLink[]>();
  for (const [groupKey, ids] of Object.entries(layout.linkOrder)) {
    if (!groupKeys.has(groupKey)) continue;
    const links = ids.flatMap(id => {
      const link = linkById.get(id);
      if (!link || placed.has(id)) return [];
      placed.add(id);
      return [link];
    });
    ordered.set(groupKey, links);
  }

  const groups: SidebarLayoutGroup[] = [
    ...builtIn.map(({ section: { links: _links, moreLinks: _moreLinks, ...section }, links }) => ({
      ...section,
      custom: false,
      links: [...(ordered.get(section.key) ?? []), ...links.filter(link => !placed.has(link.id))],
    })),
    ...layout.customGroups.map(group => ({ ...group, custom: true, links: ordered.get(group.key) ?? [] })),
  ];

  const order = layout.groupOrder ?? [];
  const rank = (key: string) => {
    const index = order.indexOf(key);
    return index === -1 ? order.length : index;
  };
  // A stable sort keeps groups the order doesn't mention in their default places, after the ones it does.
  return groups
    .map((group, index) => ({ group, index }))
    .sort((a, b) => rank(a.group.key) - rank(b.group.key) || a.index - b.index)
    .map(({ group }) => group);
}

/** The layout a sidebar that can't be rearranged honours: placements of its optional links, nothing else. */
export function visibilityOnly({
  layout,
  sections,
}: {
  layout: SidebarLayout;
  sections: SidebarSection[];
}): SidebarLayout {
  const optional = new Set(
    sections.flatMap(section => (section.moreLinks ?? []).map(link => getSidebarVisibilityKey(section.key, link))),
  );
  return {
    ...emptySidebarLayout,
    placements: Object.fromEntries(Object.entries(layout.placements).filter(([id]) => optional.has(id))),
  };
}

export function setLinkPlacement({
  layout,
  id,
  placement,
}: {
  layout: SidebarLayout;
  id: string;
  placement: SidebarLinkPlacement;
}): SidebarLayout {
  return { ...layout, placements: { ...layout.placements, [id]: placement } };
}

/** Moves a link to `index` in a group, its own or another one, keeping every other link where it was. */
export function moveLink({
  layout,
  groups,
  id,
  toGroup,
  index,
}: {
  layout: SidebarLayout;
  groups: SidebarLayoutGroup[];
  id: string;
  toGroup: string;
  index: number;
}): SidebarLayout {
  const from = groups.find(group => group.links.some(link => link.id === id));
  const to = groups.find(group => group.key === toGroup);
  if (!from || !to) return layout;
  // Dropped where it already was: nothing to save, so the layout doesn't start counting as customized.
  if (from === to && from.links.findIndex(link => link.id === id) === index) return layout;
  const fromIds = from.links.map(link => link.id).filter(linkId => linkId !== id);
  const toIds = from === to ? fromIds : to.links.map(link => link.id);
  const moved = [...toIds.slice(0, index), id, ...toIds.slice(index)];
  return {
    ...layout,
    linkOrder: { ...layout.linkOrder, [from.key]: from === to ? moved : fromIds, [to.key]: moved },
  };
}

/** Moves a group one place up (-1) or down (1). */
export function moveGroup({
  layout,
  groups,
  key,
  offset,
}: {
  layout: SidebarLayout;
  groups: SidebarLayoutGroup[];
  key: string;
  offset: -1 | 1;
}): SidebarLayout {
  const keys = groups.map(group => group.key);
  const from = keys.indexOf(key);
  const to = from + offset;
  if (from === -1 || to < 0 || to >= keys.length) return layout;
  [keys[from], keys[to]] = [keys[to] ?? key, key];
  return { ...layout, groupOrder: keys };
}

/** Adds an empty group at the end and returns its key, so the caller can focus its name. */
export function addGroup({ layout, title }: { layout: SidebarLayout; title: string }): [SidebarLayout, string] {
  const taken = new Set(layout.customGroups.map(group => group.key));
  let number = layout.customGroups.length + 1;
  while (taken.has(`custom-${number}`)) number++;
  const key = `custom-${number}`;
  return [
    {
      ...layout,
      customGroups: [...layout.customGroups, { key, title }],
      groupOrder: layout.groupOrder ? [...layout.groupOrder, key] : undefined,
    },
    key,
  ];
}

export function renameGroup({
  layout,
  key,
  title,
}: {
  layout: SidebarLayout;
  key: string;
  title: string;
}): SidebarLayout {
  return {
    ...layout,
    customGroups: layout.customGroups.map(group => (group.key === key ? { ...group, title } : group)),
  };
}

/** Deletes a group the person added; its links go back to the end of the groups they came from. */
export function removeGroup({ layout, key }: { layout: SidebarLayout; key: string }): SidebarLayout {
  const { [key]: _removed, ...linkOrder } = layout.linkOrder;
  return {
    ...layout,
    linkOrder,
    customGroups: layout.customGroups.filter(group => group.key !== key),
    groupOrder: layout.groupOrder?.filter(groupKey => groupKey !== key),
  };
}

export function isSidebarLayoutCustomized(layout: SidebarLayout) {
  return (
    Object.keys(layout.placements).length > 0 ||
    Object.keys(layout.linkOrder).length > 0 ||
    layout.customGroups.length > 0 ||
    layout.groupOrder !== undefined
  );
}

/** What a group shows: its shown links (and any hidden one whose page is open) inline, the rest in More. */
export function sidebarGroupLinks({
  group,
  isActive,
}: {
  group: SidebarLayoutGroup;
  isActive?: (link: SidebarLink, activeCandidates: SidebarLink[]) => boolean;
}) {
  const activeCandidates = group.links.map(({ link }) => link);
  const linkIsActive = (link: SidebarLink) => isActive?.(link, activeCandidates) ?? link.isActive ?? false;
  const inline = group.links.filter(({ link, placement }) => placement === 'sidebar' || linkIsActive(link));
  const more = group.links.filter(({ link, placement }) => placement === 'more' && !linkIsActive(link));
  const optional = group.links.filter(link => link.optional);
  // More stays once it has held something, so what was folded or hidden can come back without right-clicking.
  const hasMoreRow = more.length > 0 || optional.length > 1 || optional.some(link => link.placement !== 'sidebar');
  return { activeCandidates, linkIsActive, inline, more, hasMoreRow };
}
