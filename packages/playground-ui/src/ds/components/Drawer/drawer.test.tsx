// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  Drawer,
  DrawerBody,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from './drawer';
import { Button } from '@/ds/components/Button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ds/components/Select';

afterEach(() => {
  cleanup();
});

describe('Drawer', () => {
  it('mounts every drawer part inside an open drawer without throwing', () => {
    expect(() =>
      render(
        <Drawer defaultOpen>
          <DrawerTrigger>Open</DrawerTrigger>
          <DrawerContent>
            <DrawerHeader>
              <DrawerTitle>Title</DrawerTitle>
              <DrawerDescription>Description</DrawerDescription>
            </DrawerHeader>
            <DrawerBody>Body content</DrawerBody>
            <DrawerFooter>
              <DrawerClose asChild>
                <Button>Cancel</Button>
              </DrawerClose>
            </DrawerFooter>
          </DrawerContent>
        </Drawer>,
      ),
    ).not.toThrow();

    expect(screen.getByRole('heading', { name: 'Title' })).toBeDefined();
    expect(screen.getByText('Body content')).toBeDefined();
  });

  it('renders an asChild Trigger as the child element without nesting buttons', () => {
    render(
      <Drawer>
        <DrawerTrigger asChild>
          <Button>Open drawer</Button>
        </DrawerTrigger>
        <DrawerContent>
          <DrawerTitle>Title</DrawerTitle>
        </DrawerContent>
      </Drawer>,
    );

    const trigger = screen.getByRole('button', { name: 'Open drawer' });
    expect(trigger.querySelector('button')).toBeNull();
  });

  it('opens the drawer when the trigger is clicked', () => {
    render(
      <Drawer>
        <DrawerTrigger asChild>
          <Button>Open drawer</Button>
        </DrawerTrigger>
        <DrawerContent>
          <DrawerTitle>Revealed title</DrawerTitle>
        </DrawerContent>
      </Drawer>,
    );

    expect(screen.queryByText('Revealed title')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open drawer' }));
    expect(screen.getByText('Revealed title')).toBeDefined();
  });

  it('fires onOpenChange when an asChild DrawerClose is clicked', () => {
    const onOpenChange = vi.fn();
    render(
      <Drawer defaultOpen onOpenChange={onOpenChange}>
        <DrawerContent>
          <DrawerTitle>Title</DrawerTitle>
          <DrawerFooter>
            <DrawerClose asChild>
              <Button>Cancel</Button>
            </DrawerClose>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onOpenChange).toHaveBeenCalledWith(false, expect.anything());
  });

  it('maps the `side` prop to the matching Base UI swipe direction', () => {
    render(
      <Drawer side="right" defaultOpen>
        <DrawerContent>
          <DrawerTitle>Right drawer</DrawerTitle>
        </DrawerContent>
      </Drawer>,
    );

    const popup = document.querySelector('[data-slot="drawer-popup"]');
    expect(popup?.getAttribute('data-swipe-direction')).toBe('right');
  });

  it('renders a bottom sheet with a backdrop and a grab handle', () => {
    render(
      <Drawer defaultOpen>
        <DrawerContent className="custom-sheet-class">
          <DrawerTitle>Sheet</DrawerTitle>
        </DrawerContent>
      </Drawer>,
    );

    const popup = document.querySelector('[data-slot="drawer-popup"]');
    expect(document.querySelector('.drawer-backdrop')?.classList.contains('backdrop-blur-xs')).toBe(true);
    expect(document.querySelector('[data-slot="drawer-handle"]')).not.toBeNull();
    expect(popup?.classList.contains('rounded-t-xl')).toBe(true);
    expect(popup?.classList.contains('custom-sheet-class')).toBe(true);
  });

  it('renders the built-in close button by default, and hides it on request', () => {
    const onOpenChange = vi.fn();
    const { rerender } = render(
      <Drawer defaultOpen onOpenChange={onOpenChange}>
        <DrawerContent>
          <DrawerTitle>Closable drawer</DrawerTitle>
        </DrawerContent>
      </Drawer>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onOpenChange).toHaveBeenCalledWith(false, expect.anything());

    rerender(
      <Drawer open>
        <DrawerContent showCloseButton={false}>
          <DrawerTitle>No close icon</DrawerTitle>
        </DrawerContent>
      </Drawer>,
    );
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
  });

  describe('on the left or right', () => {
    it('floats a rounded panel inset from the page edges, over a light backdrop', () => {
      render(
        <Drawer side="right" defaultOpen>
          <DrawerContent className="custom-panel-class">
            <DrawerTitle>Panel</DrawerTitle>
          </DrawerContent>
        </Drawer>,
      );

      const popup = document.querySelector('[data-slot="drawer-popup"]');
      const panel = document.querySelector('[data-slot="drawer-content"]');
      expect(popup?.getAttribute('data-side')).toBe('right');
      expect(popup?.classList.contains('right-0')).toBe(true);
      expect(popup?.classList.contains('sm:p-4')).toBe(true);
      expect(panel?.classList.contains('rounded-xl')).toBe(true);
      expect(panel?.classList.contains('custom-panel-class')).toBe(true);
      expect(document.querySelector('.drawer-backdrop')?.classList.contains('bg-scrim/30')).toBe(true);
      expect(document.querySelector('[data-slot="drawer-handle"]')).toBeNull();
    });

    it('makes the whole panel swipe-exempt and leaves a grip on its inner edge to swipe it closed', () => {
      render(
        <Drawer side="left" defaultOpen>
          <DrawerContent>
            <DrawerTitle>Panel</DrawerTitle>
          </DrawerContent>
        </Drawer>,
      );

      const panel = document.querySelector('[data-slot="drawer-content"]');
      const grip = document.querySelector('[data-slot="drawer-side-handle"]');
      expect(panel?.hasAttribute('data-drawer-content')).toBe(true);
      expect(panel?.contains(grip)).toBe(false);
      expect(grip?.classList.contains('right-0')).toBe(true);
    });

    it('sets the width by size and depth', () => {
      render(
        <>
          <Drawer side="right" defaultOpen>
            <DrawerContent aria-label="Medium" depth={2}>
              a
            </DrawerContent>
          </Drawer>
          <Drawer side="right" defaultOpen>
            <DrawerContent aria-label="Wide" size="wide" depth={2}>
              b
            </DrawerContent>
          </Drawer>
          <Drawer side="right" defaultOpen>
            <DrawerContent aria-label="Full" size="full">
              c
            </DrawerContent>
          </Drawer>
          <Drawer side="right" defaultOpen>
            <DrawerContent aria-label="Custom" width="56rem" depth={3}>
              d
            </DrawerContent>
          </Drawer>
        </>,
      );

      // Each later modal marks the ones before it inert, so query hidden dialogs too.
      const dialog = (name: string) => screen.getByRole('dialog', { name, hidden: true });
      expect(dialog('Medium').className).toContain('w-lg');
      expect(dialog('Wide').className).toContain('w-4/5');
      // A deeper same-size drawer is trimmed so the one beneath peeks out.
      expect(dialog('Wide').style.width).toBe('calc(80% - 1.5rem)');
      expect(dialog('Full').className).toContain('w-full');
      expect(dialog('Full').style.width).toBe('');
      expect(dialog('Custom').style.width).toBe('56rem');
      expect(dialog('Custom').getAttribute('data-size')).toBeNull();
    });

    it('closes the deeper of two sibling drawers first on Escape', () => {
      const onResultChange = vi.fn();
      const onScoreChange = vi.fn();
      const Siblings = ({ scoreOpen }: { scoreOpen: boolean }) => (
        <>
          <Drawer side="right" open onOpenChange={onResultChange}>
            <DrawerContent aria-label="Result" depth={1}>
              Result
            </DrawerContent>
          </Drawer>
          <Drawer side="right" open={scoreOpen} onOpenChange={onScoreChange}>
            <DrawerContent aria-label="Score" depth={2}>
              Score
            </DrawerContent>
          </Drawer>
        </>
      );
      const { rerender } = render(<Siblings scoreOpen={false} />);
      rerender(<Siblings scoreOpen />);

      fireEvent.keyDown(screen.getByRole('dialog', { name: 'Score' }), { key: 'Escape' });

      expect(onScoreChange).toHaveBeenCalledWith(false, expect.anything());
      expect(onResultChange).not.toHaveBeenCalled();
    });

    it('stacks a drawer nested in another one', () => {
      render(
        <Drawer side="right" defaultOpen>
          <DrawerContent aria-label="Span">
            <Drawer side="right" defaultOpen>
              <DrawerContent aria-label="Score">Nested</DrawerContent>
            </Drawer>
          </DrawerContent>
        </Drawer>,
      );

      expect(screen.getByRole('dialog', { name: 'Score' })).toBeDefined();
      const popups = document.querySelectorAll('[data-slot="drawer-popup"]');
      expect(popups).toHaveLength(2);
      expect(popups[0]?.hasAttribute('data-nested-drawer-open')).toBe(true);
    });
  });

  it('portals a nested Select into a swipe-exempt region inside the popup', async () => {
    render(
      <Drawer side="right" defaultOpen>
        <DrawerContent aria-label="Span details">
          <Select defaultValue="apple">
            <SelectTrigger>
              <SelectValue placeholder="Pick one" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="apple">Apple</SelectItem>
              <SelectItem value="banana">Banana</SelectItem>
            </SelectContent>
          </Select>
        </DrawerContent>
      </Drawer>,
    );

    fireEvent.click(screen.getByRole('combobox'));
    const option = await screen.findByRole('option', { name: 'Banana' });

    expect(document.querySelector('[data-slot="drawer-popup"]')?.contains(option)).toBe(true);
    expect(option.closest('[data-drawer-content]')).not.toBeNull();
  });

  it('leaves the page interactive without a backdrop when not modal', () => {
    render(
      <Drawer side="right" modal={false} defaultOpen>
        <DrawerContent>
          <DrawerTitle>Non-modal drawer</DrawerTitle>
        </DrawerContent>
      </Drawer>,
    );

    expect(document.querySelector('.drawer-backdrop')).toBeNull();
    expect(document.querySelector('[data-slot="drawer-viewport"]')?.classList.contains('pointer-events-none')).toBe(
      true,
    );
  });
});
