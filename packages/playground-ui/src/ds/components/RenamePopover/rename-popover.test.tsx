// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RenamePopover, RenamePopoverTrigger } from './rename-popover';
import type { RenamePopoverProps } from './rename-popover';
import { DropdownMenu } from '@/ds/components/DropdownMenu';

afterEach(cleanup);

/** A heading renamed by clicking it, holding the name its host stored. */
function Heading({ save, ...props }: { save?: (name: string) => Promise<unknown> } & Partial<RenamePopoverProps>) {
  const [name, setName] = useState('Planning');
  return (
    <h2>
      <RenamePopover
        name={name}
        label="Phase name"
        onRename={async next => {
          await save?.(next);
          setName(next);
        }}
        {...props}
      >
        <RenamePopoverTrigger>{name}</RenamePopoverTrigger>
      </RenamePopover>
    </h2>
  );
}

/** A row renamed from its menu. */
function Row() {
  const [name, setName] = useState('Fix login');
  const [renaming, setRenaming] = useState(false);
  const row = useRef<HTMLDivElement>(null);
  return (
    <div ref={row}>
      <span>{name}</span>
      <DropdownMenu>
        <DropdownMenu.Trigger>Actions</DropdownMenu.Trigger>
        <DropdownMenu.Content>
          <DropdownMenu.Item onClick={() => setRenaming(true)}>Rename</DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu>
      <RenamePopover
        name={name}
        label="Session title"
        anchor={row}
        open={renaming}
        onOpenChange={setRenaming}
        onRename={setName}
      />
    </div>
  );
}

const field = () => screen.findByRole<HTMLInputElement>('textbox', { name: 'Phase name' });
const closed = () => waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());

async function open(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Planning' }));
  const input = await field();
  await waitFor(() => expect(document.activeElement).toBe(input));
  return input;
}

describe('RenamePopover', () => {
  it('names something new with the suggested text, as it is or typed over', async () => {
    const user = userEvent.setup();
    const onRename = vi.fn();
    render(<RenamePopover name="" suggestion="Open bugs" label="View name" open onRename={onRename} />);

    const input = await screen.findByRole<HTMLInputElement>('textbox', { name: 'View name' });
    expect(input.value).toBe('Open bugs');
    await user.click(screen.getByRole('button', { name: /^Done/ }));
    expect(onRename).toHaveBeenLastCalledWith('Open bugs');

    await user.clear(input);
    await user.type(input, 'My bugs{Enter}');
    expect(onRename).toHaveBeenLastCalledWith('My bugs');
  });

  it('replaces the name typed over it, on Enter or Done', async () => {
    const user = userEvent.setup();
    const save = vi.fn(async (_name: string) => {});
    render(<Heading save={save} />);
    expect(screen.getByRole('heading', { name: 'Planning' })).toBeTruthy();

    await open(user);
    // The name is selected, so typing replaces it.
    await user.keyboard('  Design {Enter}');
    expect(await screen.findByRole('heading', { name: 'Design' })).toBeTruthy();
    await closed();

    await user.click(screen.getByRole('button', { name: 'Design' }));
    await user.type(await field(), ' review');
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(await screen.findByRole('heading', { name: 'Design review' })).toBeTruthy();
    expect(save.mock.calls).toEqual([['Design'], ['Design review']]);
  });

  it('drops the typed name on Escape, and starts from the stored one next time', async () => {
    const user = userEvent.setup();
    const save = vi.fn(async (_name: string) => {});
    render(<Heading save={save} />);

    await open(user);
    await user.keyboard('Design{Escape}');
    await closed();
    expect((await open(user)).value).toBe('Planning');
    expect(save).not.toHaveBeenCalled();
  });

  it('closes without saving a name left as it was, and saves no empty one', async () => {
    const user = userEvent.setup();
    const save = vi.fn(async (_name: string) => {});
    render(<Heading save={save} />);

    const done = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Done' });

    const input = await open(user);
    expect(done().disabled).toBe(true);
    await user.type(input, ' review');
    expect(done().disabled).toBe(false);
    await user.clear(input);
    await user.keyboard('   {Enter}');
    expect(done().disabled).toBe(true);
    // Still open: the name is only the same again once typed back.
    await user.keyboard('Planning ');
    expect(done().disabled).toBe(true);
    await user.keyboard('{Enter}');
    await closed();
    expect(save).not.toHaveBeenCalled();
  });

  it('stays open with the reason when the save is refused, until the name changes', async () => {
    const user = userEvent.setup();
    let refuse!: (error: Error) => void;
    render(<Heading save={() => new Promise((_, reject) => (refuse = reject))} />);

    await open(user);
    await user.keyboard('Design{Enter}');
    // Leaving while it saves would lose the reason.
    await user.keyboard('{Escape}');
    refuse(new Error('Another phase has this name'));

    expect((await screen.findByRole('alert')).textContent).toBe('Another phase has this name');
    const input = await field();
    expect(input.value).toBe('Design');
    await user.type(input, 's');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the reason of a refused save when Enter is pressed again and the new name already shows', async () => {
    const user = userEvent.setup();
    let refuse!: (error: Error) => void;
    // A host that shows the new name while it saves, and the old one again once it is refused.
    function Optimistic() {
      const [name, setName] = useState('Planning');
      return (
        <RenamePopover
          name={name}
          label="Phase name"
          onRename={next => {
            setName(next);
            return new Promise((_, reject) => (refuse = reject)).finally(() => setName('Planning'));
          }}
        >
          <RenamePopoverTrigger>{name}</RenamePopoverTrigger>
        </RenamePopover>
      );
    }
    render(<Optimistic />);

    await open(user);
    await user.keyboard('Design{Enter}');
    expect(await screen.findByText('Design')).toBeTruthy();
    await user.keyboard('{Enter}');
    refuse(new Error('Another phase has this name'));

    expect((await screen.findByRole('alert')).textContent).toBe('Another phase has this name');
    expect((await field()).value).toBe('Design');
  });

  it('does not save on the Enter that confirms an input-method candidate', async () => {
    const user = userEvent.setup();
    render(<Heading />);

    const input = await open(user);
    await user.keyboard('にほん');
    // `false` once a handler prevents what the key does by default: submitting the form.
    expect(fireEvent.keyDown(input, { key: 'Enter', isComposing: true })).toBe(false);
    expect(fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })).toBe(false);
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(true);
  });

  it('cuts what is typed to what the store keeps', async () => {
    const user = userEvent.setup();
    render(<Heading clip={text => [...text].slice(0, 3).join('')} />);
    const input = await open(user);
    await user.paste('🚀🚀🚀🚀');
    expect(input.value).toBe('🚀🚀🚀');
  });

  it('does not submit a form around the trigger', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(
      <form onSubmit={onSubmit}>
        <Heading />
      </form>,
    );
    await open(user);
    await user.keyboard('Design{Enter}');
    expect(await screen.findByRole('heading', { name: 'Design' })).toBeTruthy();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('opens from a menu item with the field focused', async () => {
    const user = userEvent.setup();
    render(<Row />);
    await user.click(screen.getByRole('button', { name: 'Actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Rename' }));

    const popover = await screen.findByRole('dialog', { name: 'Session title' });
    const input = within(popover).getByRole('textbox', { name: 'Session title' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(input));
    await user.keyboard('Fix the login redirect{Enter}');
    expect(await screen.findByText('Fix the login redirect')).toBeTruthy();
  });
});
