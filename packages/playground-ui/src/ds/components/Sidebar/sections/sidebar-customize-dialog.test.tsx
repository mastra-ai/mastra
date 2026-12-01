// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Sidebar } from '../sidebar';
import type { SidebarSection } from './sidebar-sections';

const storageKey = 'sidebar-customize-test';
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

function renderSidebar() {
  return render(
    <Sidebar.Provider>
      <Sidebar>
        <Sidebar.Nav aria-label="Main">
          <Sidebar.Sections sections={sections} visibilityStorageKey={storageKey} isActive={() => false} />
        </Sidebar.Nav>
      </Sidebar>
    </Sidebar.Provider>,
  );
}

async function openCustomize() {
  fireEvent.click(screen.getByRole('button', { name: 'More' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Customize sidebar' }));
  return screen.findByRole('dialog', { name: 'Customize sidebar' });
}

async function chooseGroupAction(dialog: HTMLElement, group: string, action: string) {
  fireEvent.click(within(dialog).getByRole('button', { name: `${group} actions` }));
  fireEvent.click(await screen.findByRole('menuitem', { name: action }));
}

/** The sidebar's links in order; the open dialog makes the sidebar inert, so hidden ones count. */
function sidebarLinks() {
  return within(screen.getByRole('navigation', { name: 'Main', hidden: true }))
    .queryAllByRole('link', { hidden: true })
    .map(link => link.textContent);
}

beforeEach(() => localStorage.clear());
afterEach(cleanup);

describe('Customize sidebar', () => {
  it('lists every group and link, with where each link shows', async () => {
    renderSidebar();
    const dialog = await openCustomize();

    expect(within(dialog).getByRole('region', { name: 'Top' })).toBeTruthy();
    const configure = within(dialog).getByRole('region', { name: 'Configure' });
    expect(within(configure).getByRole('combobox', { name: 'Prompts placement' }).textContent).toContain('Always show');
    expect(within(configure).getByRole('combobox', { name: 'Browsers placement' }).textContent).toContain(
      'Hide in More menu',
    );
    expect(within(dialog).getByRole('button', { name: 'Reset to default' }).hasAttribute('disabled')).toBe(true);
  });

  it('adds a group, names it, moves it to the top and deletes it', async () => {
    renderSidebar();
    const dialog = await openCustomize();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Add group' }));
    const name = await within(dialog).findByRole('textbox', { name: 'Group name' });
    fireEvent.change(name, { target: { value: 'Daily' } });
    await chooseGroupAction(dialog, 'Daily', 'Move up');
    await chooseGroupAction(dialog, 'Daily', 'Move up');

    expect(
      within(dialog)
        .getAllByRole('region')
        .map(region => region.getAttribute('aria-label')),
    ).toEqual(['Daily', 'Top', 'Configure']);
    await chooseGroupAction(dialog, 'Daily', 'Delete group');
    await waitFor(() => expect(within(dialog).queryByRole('region', { name: 'Daily' })).toBeNull());
  });

  it('moves a link to another group and up within it from its menu, without dragging', async () => {
    renderSidebar();
    const dialog = await openCustomize();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Move Chat to…' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Move to Configure' }));
    await waitFor(() => expect(sidebarLinks()).toEqual(['Agents', 'Prompts', 'Chat']));

    fireEvent.click(within(dialog).getByRole('button', { name: 'Move Chat to…' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Move up' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move Chat to…' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Move up' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move Chat to…' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Move up' }));
    await waitFor(() => expect(sidebarLinks()).toEqual(['Agents', 'Chat', 'Prompts']));
  });

  it('puts every link back where it started on Reset', async () => {
    renderSidebar();
    const dialog = await openCustomize();

    fireEvent.click(within(dialog).getByRole('combobox', { name: 'Chat placement' }));
    const never = await screen.findByRole('option', { name: 'Never show' });
    fireEvent.pointerDown(never, { pointerType: 'mouse' });
    fireEvent.click(never, { detail: 1 });
    await waitFor(() => expect(sidebarLinks()).not.toContain('Chat'));

    fireEvent.click(within(dialog).getByRole('button', { name: 'Reset to default' }));
    await waitFor(() => expect(sidebarLinks().slice(0, 2)).toEqual(['Chat', 'Agents']));
    expect(within(dialog).getByRole('button', { name: 'Reset to default' }).hasAttribute('disabled')).toBe(true);
  });
});
