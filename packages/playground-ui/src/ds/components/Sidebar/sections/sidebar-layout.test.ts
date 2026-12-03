import { describe, expect, it } from 'vitest';
import {
  addGroup,
  applySidebarLayout,
  emptySidebarLayout,
  moveGroup,
  moveLink,
  removeGroup,
  renameGroup,
  serializeSidebarLayout,
  setLinkPlacement,
  storedSidebarLayoutSchema,
} from './sidebar-layout';
import type { SidebarLayout } from './sidebar-layout';
import type { SidebarSection } from './sidebar-sections';

const sections: SidebarSection[] = [
  {
    key: 'main',
    links: [
      { name: 'Chat', url: '/chat' },
      { name: 'Agents', url: '/agents' },
    ],
  },
  {
    key: 'configure',
    title: 'Configure',
    links: [{ name: 'Prompts', url: '/prompts' }],
    moreLinks: [
      { name: 'Sandboxes', url: '/sandboxes' },
      { name: 'Browsers', url: '/browsers' },
    ],
  },
];

function names(layout: SidebarLayout, from = sections) {
  return applySidebarLayout(from, layout).map(group => [group.key, group.links.map(link => link.link.name)]);
}

describe('applySidebarLayout', () => {
  it('keeps the default order, with optional links folded into More', () => {
    const groups = applySidebarLayout(sections, emptySidebarLayout);
    expect(names(emptySidebarLayout)).toEqual([
      ['main', ['Chat', 'Agents']],
      ['configure', ['Prompts', 'Sandboxes', 'Browsers']],
    ]);
    expect(groups[1]?.links.map(link => link.placement)).toEqual(['sidebar', 'more', 'more']);
  });

  it('adds links and groups the app gained since the layout was saved, in their default places', () => {
    const layout = moveLink({
      layout: emptySidebarLayout,
      groups: applySidebarLayout(sections, emptySidebarLayout),
      id: 'main:Agents',
      toGroup: 'main',
      index: 0,
    });
    const [main, ...rest] = sections;
    const grown: SidebarSection[] = [
      { key: 'main', links: [...(main?.links ?? []), { name: 'Skills', url: '/skills' }] },
      ...rest,
      { key: 'evaluate', title: 'Evaluate', links: [{ name: 'Scorers', url: '/scorers' }] },
    ];
    expect(names(layout, grown)).toEqual([
      ['main', ['Agents', 'Chat', 'Skills']],
      ['configure', ['Prompts', 'Sandboxes', 'Browsers']],
      ['evaluate', ['Scorers']],
    ]);
  });

  it('drops links the app no longer has', () => {
    const layout: SidebarLayout = { ...emptySidebarLayout, linkOrder: { main: ['main:Gone', 'main:Agents'] } };
    expect(names(layout)[0]).toEqual(['main', ['Agents', 'Chat']]);
  });
});

describe('moving links and groups', () => {
  const groups = applySidebarLayout(sections, emptySidebarLayout);

  it('moves a link into another group, keeping its id and placement', () => {
    const layout = setLinkPlacement({
      layout: moveLink({ layout: emptySidebarLayout, groups, id: 'configure:Browsers', toGroup: 'main', index: 1 }),
      id: 'configure:Browsers',
      placement: 'sidebar',
    });
    expect(names(layout)).toEqual([
      ['main', ['Chat', 'Browsers', 'Agents']],
      ['configure', ['Prompts', 'Sandboxes']],
    ]);
    expect(applySidebarLayout(sections, layout)[0]?.links[1]?.placement).toBe('sidebar');
  });

  it('adds a group, fills it, renames it and moves it up', () => {
    const [added, key] = addGroup({ layout: emptySidebarLayout, title: 'New group' });
    const filled = moveLink({
      layout: added,
      groups: applySidebarLayout(sections, added),
      id: 'main:Chat',
      toGroup: key,
      index: 0,
    });
    const renamed = renameGroup({ layout: filled, key, title: 'Daily' });
    const moved = moveGroup({ layout: renamed, groups: applySidebarLayout(sections, renamed), key, offset: -1 });
    expect(names(moved)).toEqual([
      ['main', ['Agents']],
      [key, ['Chat']],
      ['configure', ['Prompts', 'Sandboxes', 'Browsers']],
    ]);
    expect(applySidebarLayout(sections, moved)[1]).toMatchObject({ title: 'Daily', custom: true });
  });

  it('returns a deleted group’s links to the end of the groups they came from', () => {
    const [added, key] = addGroup({ layout: emptySidebarLayout, title: 'Mine' });
    const filled = moveLink({
      layout: added,
      groups: applySidebarLayout(sections, added),
      id: 'configure:Sandboxes',
      toGroup: key,
      index: 0,
    });
    expect(names(removeGroup({ layout: filled, key }))).toEqual([
      ['main', ['Chat', 'Agents']],
      ['configure', ['Prompts', 'Browsers', 'Sandboxes']],
    ]);
  });

  it('saves nothing when a link is dropped where it already is', () => {
    expect(moveLink({ layout: emptySidebarLayout, groups, id: 'main:Agents', toGroup: 'main', index: 1 })).toBe(
      emptySidebarLayout,
    );
  });

  it('leaves the first and last groups in place when asked to move past the ends', () => {
    expect(moveGroup({ layout: emptySidebarLayout, groups, key: 'main', offset: -1 })).toBe(emptySidebarLayout);
    expect(moveGroup({ layout: emptySidebarLayout, groups, key: 'configure', offset: 1 })).toBe(emptySidebarLayout);
  });
});

describe('storedSidebarLayoutSchema', () => {
  it('reads a saved layout back', () => {
    const [layout] = addGroup({ layout: emptySidebarLayout, title: 'Mine' });
    expect(storedSidebarLayoutSchema.parse(JSON.parse(serializeSidebarLayout(layout)))).toEqual(layout);
  });

  it('keeps placements saved before links could move', () => {
    expect(storedSidebarLayoutSchema.parse({ 'configure:Browsers': 'sidebar' })).toEqual({
      ...emptySidebarLayout,
      placements: { 'configure:Browsers': 'sidebar' },
    });
  });
});
