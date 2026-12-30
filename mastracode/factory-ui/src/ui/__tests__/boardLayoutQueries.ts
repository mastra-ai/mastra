import { act, screen, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';

/** A list group's heading toggle, named by its stage label and, once loaded, its count. */
export function stageToggle(label: string, container: HTMLElement = document.body): HTMLElement {
  return within(container).getByRole('button', { name: new RegExp(`^${label}(, \\d+)?$`) });
}

/** The toolbar button carrying the open view's name. */
export function viewTrigger(name: string): HTMLElement {
  return screen.getByRole('button', { name: `View: ${name}` });
}

/** Opens a view from the view menu; "All cards" leaves them all. */
export async function openView(user: UserEvent, name: string): Promise<void> {
  await user.click(await screen.findByRole('button', { name: /^View: / }));
  await user.click(await screen.findByRole('menuitemradio', { name: new RegExp(`^${name}`) }));
}

/** Picks one of a saved view's actions in the view menu, which leaves the open view as it is. */
export async function pickViewAction(user: UserEvent, name: string, action: string): Promise<void> {
  await user.click(await screen.findByRole('button', { name: /^View: / }));
  const actions = await screen.findByRole('menuitem', { name: `Actions for ${name}` });
  // jsdom has no geometry: pointer travel into a submenu leaves Base UI's safe polygon and closes it.
  act(() => actions.focus());
  await user.keyboard('{ArrowRight}');
  await user.click(await screen.findByRole('menuitem', { name: action }));
}

/** Types the name asked for once a view is being saved, or keeps the suggested one. */
export async function nameView(user: UserEvent, name?: string): Promise<void> {
  const field = await screen.findByRole('textbox', { name: 'View name' });
  if (name) await user.clear(field);
  await user.type(field, `${name ?? ''}{Enter}`);
}

export async function pickLayout(user: UserEvent, layout: 'List' | 'Board'): Promise<void> {
  await user.click(await screen.findByRole('button', { name: /^Layout: / }));
  await user.click(await screen.findByRole('menuitemradio', { name: layout }));
}

/** Boards open as a list; this saves a view that keeps the Kanban layout. */
export async function saveKanbanView(user: UserEvent): Promise<void> {
  await pickLayout(user, 'Board');
  await user.click(screen.getByRole('button', { name: /^View: / }));
  await user.click(await screen.findByRole('menuitem', { name: /^New view/ }));
  await nameView(user, 'Kanban');
  await screen.findByRole('button', { name: 'View: Kanban' });
  await screen.findByRole('group', { name: 'Board columns' });
}
