// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as React from 'react';
import { afterEach, assert, describe, expect, it, vi } from 'vitest';

import { Command, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from './command';

if (typeof globalThis.ResizeObserver === 'undefined') {
  class ResizeObserverPolyfill {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  globalThis.ResizeObserver = ResizeObserverPolyfill;
}

if (typeof globalThis.Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

afterEach(() => {
  cleanup();
});

describe('Command', () => {
  it('labels the command input when CommandDialog receives commandLabel', () => {
    render(
      <CommandDialog open onOpenChange={() => {}} commandLabel="Filter commands">
        <CommandInput placeholder="Search commands" />
      </CommandDialog>,
    );

    expect(screen.getByRole('combobox', { name: 'Filter commands' })).toBeDefined();
  });

  it('wraps selection when navigating beyond the first command', () => {
    render(
      <CommandDialog open onOpenChange={() => {}}>
        <CommandInput placeholder="Search commands" />
        <CommandList>
          <CommandGroup heading="Navigation">
            <CommandItem value="settings">Settings</CommandItem>
            <CommandItem value="profile">Profile</CommandItem>
          </CommandGroup>
        </CommandList>
      </CommandDialog>,
    );

    const input = screen.getByPlaceholderText('Search commands');
    fireEvent.keyDown(input, { key: 'ArrowUp', code: 'ArrowUp' });

    assert.equal(screen.getByRole('option', { name: 'Profile' }).getAttribute('aria-selected'), 'true');
  });

  it('closes CommandDialog when Escape is pressed inside the input', async () => {
    const onOpenChange = vi.fn();

    render(
      <CommandDialog open onOpenChange={onOpenChange}>
        <CommandInput placeholder="Search commands" />
        <CommandList>
          <CommandGroup heading="Navigation">
            <CommandItem value="settings">Settings</CommandItem>
          </CommandGroup>
        </CommandList>
      </CommandDialog>,
    );

    fireEvent.keyDown(screen.getByPlaceholderText('Search commands'), {
      key: 'Escape',
      code: 'Escape',
    });

    await waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false, expect.anything());
    });
  });

  it('stops non-Escape key events from leaving CommandDialog', () => {
    const onParentKeyDown = vi.fn();

    render(
      <div onKeyDown={onParentKeyDown}>
        <CommandDialog open onOpenChange={() => {}}>
          <CommandInput placeholder="Search commands" />
          <CommandList>
            <CommandGroup heading="Navigation">
              <CommandItem value="settings">Settings</CommandItem>
            </CommandGroup>
          </CommandList>
        </CommandDialog>
      </div>,
    );

    fireEvent.keyDown(screen.getByPlaceholderText('Search commands'), {
      key: 'ArrowDown',
      code: 'ArrowDown',
    });

    expect(onParentKeyDown).not.toHaveBeenCalled();
  });

  it('renders CommandDialog without the standard dialog overlay', () => {
    render(
      <CommandDialog open onOpenChange={() => {}}>
        <CommandInput placeholder="Search commands" />
      </CommandDialog>,
    );

    expect(screen.getByPlaceholderText('Search commands')).toBeDefined();
    expect(document.querySelector('[data-slot="dialog-overlay"]')).toBeNull();
  });

  it('renders the inset CommandDialog content inside a panel with the footer below it', () => {
    render(
      <CommandDialog open onOpenChange={() => {}} variant="inset" footer={<button type="button">Send feedback</button>}>
        <CommandInput placeholder="Search commands" />
      </CommandDialog>,
    );

    const panel = document.querySelector('[data-slot="command-dialog-panel"]');
    const footer = document.querySelector('[data-slot="command-dialog-footer"]');
    assert(panel && footer);
    expect(panel.contains(screen.getByPlaceholderText('Search commands'))).toBe(true);
    expect(footer.contains(screen.getByRole('button', { name: 'Send feedback' }))).toBe(true);
    expect(panel.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('drops the close button from the inset CommandDialog and keeps it on the default one', () => {
    const { rerender } = render(
      <CommandDialog open onOpenChange={() => {}}>
        <CommandInput placeholder="Search commands" />
      </CommandDialog>,
    );
    expect(screen.getByRole('button', { name: 'Close' })).toBeDefined();

    rerender(
      <CommandDialog open onOpenChange={() => {}} variant="inset">
        <CommandInput placeholder="Search commands" />
      </CommandDialog>,
    );
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
  });

  it('renders a custom CommandDialog overlay when requested', () => {
    render(
      <CommandDialog open onOpenChange={() => {}} showOverlay overlayClassName="bg-sidebar/40 backdrop-blur-none">
        <CommandInput placeholder="Search commands" />
      </CommandDialog>,
    );

    const overlay = document.querySelector('[data-slot="dialog-overlay"]');
    expect(overlay?.className).toContain('bg-sidebar/40');
    expect(overlay?.className).toContain('backdrop-blur-none');
    expect(overlay?.className).not.toContain('backdrop-blur-xs');
  });

  it('renders CommandInput rightSlot without replacing the input', () => {
    render(
      <Command>
        <CommandInput placeholder="Search commands" rightSlot={<span>Esc</span>} />
      </Command>,
    );

    expect(screen.getByPlaceholderText('Search commands')).toBeDefined();
    expect(screen.getByText('Esc')).toBeDefined();
  });

  it('applies CommandInput wrapperClassName to the input wrapper', () => {
    render(
      <Command>
        <CommandInput placeholder="Search commands" wrapperClassName="custom-wrapper" />
      </Command>,
    );

    expect(screen.getByPlaceholderText('Search commands').parentElement?.classList.contains('custom-wrapper')).toBe(
      true,
    );
  });

  it('renders CommandList inside ScrollArea when requested', () => {
    render(
      <Command>
        <CommandList
          scrollArea
          scrollAreaClassName="scroll-root"
          scrollAreaViewportClassName="scroll-viewport"
          className="custom-list"
        >
          <CommandGroup heading="Navigation">
            <CommandItem value="settings">Settings</CommandItem>
          </CommandGroup>
        </CommandList>
      </Command>,
    );

    const list = screen.getByRole('listbox', { name: 'Suggestions' });
    const viewport = document.querySelector('.scroll-viewport');

    expect(list.classList.contains('custom-list')).toBe(true);
    expect(document.querySelector('.scroll-root')?.contains(list)).toBe(true);
    expect(viewport?.contains(list)).toBe(true);
  });

  it('removes the browser focus outline from CommandList', () => {
    render(
      <Command>
        <CommandList>
          <CommandGroup heading="Navigation">
            <CommandItem value="settings">Settings</CommandItem>
          </CommandGroup>
        </CommandList>
      </Command>,
    );

    const list = screen.getByRole('listbox', { name: 'Suggestions' });
    expect(list.classList.contains('focus-visible:outline-none')).toBe(true);
  });

  it('preserves DOM order while filtering matching items', async () => {
    render(
      <CommandDialog open onOpenChange={() => {}}>
        <CommandInput placeholder="Search commands" />
        <CommandList>
          <CommandEmpty>No results found.</CommandEmpty>
          <CommandGroup heading="Navigation">
            <CommandItem value="beta weather agent">Beta Weather</CommandItem>
            <CommandItem value="alpha weather agent">Alpha Weather</CommandItem>
            <CommandItem value="weather workflow">Weather Workflow</CommandItem>
          </CommandGroup>
        </CommandList>
      </CommandDialog>,
    );

    fireEvent.change(screen.getByPlaceholderText('Search commands'), {
      target: { value: 'weather agent' },
    });

    const beta = screen.getByText('Beta Weather').closest('[cmdk-item]');
    const alpha = screen.getByText('Alpha Weather').closest('[cmdk-item]');

    await waitFor(() => {
      expect(beta?.hasAttribute('hidden')).toBe(false);
      expect(alpha?.hasAttribute('hidden')).toBe(false);
      expect(screen.queryByText('Weather Workflow')).toBeNull();
    });

    assert(beta, 'Expected filtered command items');
    assert(alpha, 'Expected filtered command items');
    const betaItem = beta;
    const alphaItem = alpha;
    expect(Boolean(betaItem.compareDocumentPosition(alphaItem) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  });

  it('ranks the best match first, across groups', async () => {
    render(
      <CommandDialog open onOpenChange={() => {}}>
        <CommandInput placeholder="Search commands" />
        <CommandList>
          <CommandGroup heading="Pages">
            <CommandItem value="Shipping settings">Shipping settings</CommandItem>
          </CommandGroup>
          <CommandGroup heading="Projects">
            <CommandItem value="mothership p1">mothership</CommandItem>
            <CommandItem value="shipyard p2">shipyard</CommandItem>
          </CommandGroup>
        </CommandList>
      </CommandDialog>,
    );

    const input = screen.getByPlaceholderText('Search commands');
    const shownOptions = () => screen.getAllByRole('option').map(option => option.textContent);

    // `shipy` hides mothership; deleting the `y` brings it back, below the better match.
    fireEvent.change(input, { target: { value: 'shipy' } });
    await waitFor(() => expect(shownOptions()).toEqual(['shipyard']));
    fireEvent.change(input, { target: { value: 'ship' } });
    await waitFor(() => expect(shownOptions()).toEqual(['Shipping settings', 'shipyard', 'mothership']));

    // Clearing the search puts every row back where the source has it.
    fireEvent.change(input, { target: { value: '' } });
    await waitFor(() => expect(shownOptions()).toEqual(['Shipping settings', 'mothership', 'shipyard']));
  });

  it('selects the best match when a row comes back into view above it', async () => {
    render(
      <CommandDialog open onOpenChange={() => {}}>
        <CommandInput placeholder="Search commands" />
        <CommandList>
          <CommandGroup heading="Projects">
            <CommandItem value="mothership p1">mothership</CommandItem>
            <CommandItem value="shipyard p2">shipyard</CommandItem>
          </CommandGroup>
        </CommandList>
      </CommandDialog>,
    );
    const input = screen.getByPlaceholderText('Search commands');

    fireEvent.change(input, { target: { value: 'shipy' } });
    await waitFor(() => expect(screen.queryByText('mothership')).toBeNull());
    fireEvent.change(input, { target: { value: 'ship' } });

    await waitFor(() => {
      expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['shipyard', 'mothership']);
      expect(screen.getByRole('option', { selected: true }).textContent).toBe('shipyard');
    });
  });

  it('keeps the row a user moved to when more rows arrive under the same search', async () => {
    function LateRows({ late }: { late: boolean }) {
      return (
        <CommandDialog open onOpenChange={() => {}}>
          <CommandInput placeholder="Search commands" />
          <CommandList>
            <CommandGroup heading="Projects">
              {late && <CommandItem value="ship">ship</CommandItem>}
              <CommandItem value="shipyard">shipyard</CommandItem>
              <CommandItem value="mothership">mothership</CommandItem>
            </CommandGroup>
          </CommandList>
        </CommandDialog>
      );
    }
    const { rerender } = render(<LateRows late={false} />);
    const input = screen.getByPlaceholderText('Search commands');
    const selectedRow = () => screen.getByRole('option', { selected: true }).textContent;

    fireEvent.change(input, { target: { value: 'ship' } });
    await waitFor(() => expect(selectedRow()).toBe('shipyard'));
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    await waitFor(() => expect(selectedRow()).toBe('mothership'));

    // A better match arrives late, as debounced server results do: it ranks first but takes no selection.
    rerender(<LateRows late />);
    await waitFor(() => expect(screen.getAllByRole('option').map(option => option.textContent)[0]).toBe('ship'));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(selectedRow()).toBe('mothership');
  });

  it('starts on the row named by defaultValue', () => {
    render(
      <Command defaultValue="second">
        <CommandList>
          <CommandItem value="first">first</CommandItem>
          <CommandItem value="second">second</CommandItem>
        </CommandList>
      </Command>,
    );

    expect(screen.getByRole('option', { selected: true }).textContent).toBe('second');
  });

  it('scrolls the row the arrow keys moved to into view, not the one they left', () => {
    const scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView');
    render(
      <Command>
        <CommandInput placeholder="Search commands" />
        <CommandList>
          <CommandItem value="first">first</CommandItem>
          <CommandItem value="second">second</CommandItem>
          <CommandItem value="third">third</CommandItem>
        </CommandList>
      </Command>,
    );

    fireEvent.keyDown(screen.getByPlaceholderText('Search commands'), { key: 'ArrowDown', code: 'ArrowDown' });

    expect(scrollIntoView.mock.contexts.at(-1)).toBe(screen.getByRole('option', { name: 'second' }));
    scrollIntoView.mockRestore();
  });

  it('does not scroll a clicked row after a key that moved nothing', () => {
    render(
      <Command>
        <CommandInput placeholder="Search commands" />
        <CommandList>
          <CommandItem value="first">first</CommandItem>
          <CommandItem value="second">second</CommandItem>
        </CommandList>
      </Command>,
    );
    const input = screen.getByPlaceholderText('Search commands');
    fireEvent.keyDown(input, { key: 'ArrowDown', code: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowDown', code: 'ArrowDown' });
    const scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView');

    const first = screen.getByRole('option', { name: 'first' });
    fireEvent.pointerDown(first);
    fireEvent.click(first);

    expect(first.getAttribute('aria-selected')).toBe('true');
    expect(scrollIntoView.mock.contexts).not.toContain(first);
    scrollIntoView.mockRestore();
  });

  it('keeps rows mounted while a search runs and remounts them only when it clears', async () => {
    const mounts: string[] = [];
    function Row({ name }: { name: string }) {
      React.useEffect(() => {
        mounts.push(name);
      }, [name]);
      return <>{name}</>;
    }
    render(
      <CommandDialog open onOpenChange={() => {}}>
        <CommandInput placeholder="Search commands" />
        <CommandList>
          <CommandGroup heading="Pages">
            <CommandItem value="Settings">
              <Row name="Settings" />
            </CommandItem>
          </CommandGroup>
        </CommandList>
      </CommandDialog>,
    );
    const input = screen.getByPlaceholderText('Search commands');
    await waitFor(() => expect(mounts).toEqual(['Settings']));

    fireEvent.change(input, { target: { value: 's' } });
    fireEvent.change(input, { target: { value: 'set' } });
    await waitFor(() => expect(screen.getByRole('option').textContent).toBe('Settings'));
    expect(mounts).toEqual(['Settings']);

    fireEvent.change(input, { target: { value: '' } });
    await waitFor(() => expect(mounts).toEqual(['Settings', 'Settings']));
  });

  it('puts rows back in source order when a host clears a controlled search', async () => {
    function ControlledSearch({ search }: { search: string }) {
      return (
        <Command>
          <CommandInput placeholder="Search commands" value={search} />
          <CommandList>
            <CommandItem value="mothership">mothership</CommandItem>
            <CommandItem value="shipyard">shipyard</CommandItem>
            <CommandItem value="other">other</CommandItem>
          </CommandList>
        </Command>
      );
    }
    const rows = () => screen.getAllByRole('option').map(option => option.textContent);
    const { rerender } = render(<ControlledSearch search="" />);

    rerender(<ControlledSearch search="ship" />);
    await waitFor(() => expect(rows()).toEqual(['shipyard', 'mothership']));

    rerender(<ControlledSearch search="" />);
    await waitFor(() => expect(rows()).toEqual(['mothership', 'shipyard', 'other']));
  });
});
