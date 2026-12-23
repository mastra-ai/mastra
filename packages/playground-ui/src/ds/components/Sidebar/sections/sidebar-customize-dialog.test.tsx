// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

function renderSidebar({ reorderable = true }: { reorderable?: boolean } = {}) {
  return render(
    <Sidebar.Provider>
      <Sidebar>
        <Sidebar.Nav aria-label="Main">
          <Sidebar.Sections
            sections={sections}
            visibilityStorageKey={storageKey}
            isActive={() => false}
            customizable
            reorderable={reorderable}
          />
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

/** The sidebar's links in order; the open dialog makes the sidebar inert, so hidden ones count. */
function sidebarLinks() {
  return within(screen.getByRole('navigation', { name: 'Main', hidden: true }))
    .queryAllByRole('link', { hidden: true })
    .map(link => link.textContent);
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Customize sidebar', () => {
  it('only shows and hides the optional links unless the sidebar is reorderable', async () => {
    localStorage.setItem(
      storageKey,
      JSON.stringify({
        version: 2,
        placements: {},
        linkOrder: { main: ['main:Agents', 'main:Chat'] },
        customGroups: [],
      }),
    );
    renderSidebar({ reorderable: false });
    expect(sidebarLinks().slice(0, 2)).toEqual(['Chat', 'Agents']);
    const dialog = await openCustomize();

    expect(
      within(dialog)
        .getAllByRole('region')
        .map(region => region.getAttribute('aria-label')),
    ).toEqual(['Configure']);
    expect(
      within(dialog)
        .queryAllByRole('combobox')
        .map(select => select.getAttribute('aria-label')),
    ).toEqual(['Sandboxes placement', 'Browsers placement']);
    expect(within(dialog).queryByRole('button', { name: /^Move / })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Add group' })).toBeNull();
  });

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
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move Daily up' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move Daily up' }));

    expect(
      within(dialog)
        .getAllByRole('region')
        .map(region => region.getAttribute('aria-label')),
    ).toEqual(['Daily', 'Top', 'Configure']);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete Daily' }));
    await waitFor(() => expect(within(dialog).queryByRole('region', { name: 'Daily' })).toBeNull());
  });

  it('moves a link with ↑ ↓ on its grip, across into the next group at the end of its own', async () => {
    renderSidebar();
    const dialog = await openCustomize();
    const grip = () => within(dialog).getByRole('button', { name: 'Move Chat' });

    expect(within(dialog).queryByRole('button', { name: 'Move Chat down' })).toBeNull();
    fireEvent.keyDown(grip(), { key: 'ArrowDown' });
    await waitFor(() => expect(sidebarLinks().slice(0, 2)).toEqual(['Agents', 'Chat']));
    fireEvent.keyDown(grip(), { key: 'ArrowDown' });
    await waitFor(() => expect(sidebarLinks()).toEqual(['Agents', 'Chat', 'Prompts']));
    expect(within(within(dialog).getByRole('region', { name: 'Configure' })).getByText('Chat')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(grip()));

    fireEvent.keyDown(grip(), { key: 'ArrowUp' });
    await waitFor(() =>
      expect(within(within(dialog).getByRole('region', { name: 'Top' })).getByText('Chat')).toBeTruthy(),
    );
  });

  it('drags a link by its grip, showing a line where it lands, into another group', async () => {
    renderSidebar();
    const dialog = await openCustomize();
    const grip = within(dialog).getByRole('button', { name: 'Move Chat' });
    const prompts = within(within(dialog).getByRole('region', { name: 'Configure' }))
      .getByText('Prompts')
      .closest<HTMLElement>('[data-customize-row]');
    if (!prompts) throw new Error('No Prompts row');
    vi.spyOn(prompts, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 400, 36));
    // jsdom has no hit testing or pointer capture.
    for (const method of ['setPointerCapture', 'releasePointerCapture', 'hasPointerCapture'] as const) {
      Object.defineProperty(HTMLElement.prototype, method, { configurable: true, value: () => false });
    }
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => prompts });
    const pointer = { button: 0, pointerId: 1, isPrimary: true };

    fireEvent.pointerDown(grip, { ...pointer, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(grip, { ...pointer, clientX: 10, clientY: 130 });
    await waitFor(() => expect(dialog.querySelector('[data-drop-line]')).not.toBeNull());
    fireEvent.pointerUp(grip, { ...pointer, clientX: 10, clientY: 130 });

    await waitFor(() => expect(sidebarLinks()).toEqual(['Agents', 'Prompts', 'Chat']));
    expect(dialog.querySelector('[data-drop-line]')).toBeNull();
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
