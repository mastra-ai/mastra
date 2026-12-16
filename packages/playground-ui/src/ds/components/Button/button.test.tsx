// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import * as React from 'react';
import { compile } from 'tailwindcss';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DropdownMenu } from '../DropdownMenu';
import { Form } from '../Form';
import { TooltipProvider } from '../Tooltip';
import { Button, buttonVariants } from './Button';
import type { ButtonSize } from './Button';

afterEach(() => {
  cleanup();
});

describe('Button', () => {
  it('transitions color alone, not every property', () => {
    const baseClasses = buttonVariants().split(' ');
    expect(baseClasses).toEqual(
      expect.arrayContaining([
        'transition-[color]',
        'duration-fast',
        'motion-reduce:transition-none',
        'aria-disabled:pointer-events-none',
      ]),
    );
    expect(baseClasses).not.toContain('transition-all');
  });

  it('switches a toggle in one step and keeps the color fade on a plain button', async () => {
    render(
      <>
        <Button aria-pressed={false}>Unpressed</Button>
        <Button aria-pressed>Pressed</Button>
        <Button role="radio" aria-checked={false}>
          Unchecked
        </Button>
        <Button role="radio" aria-checked>
          Checked
        </Button>
        <Button>Plain</Button>
      </>,
    );
    const buttons = [...document.querySelectorAll('button')];
    const tailwind = await compile('@tailwind utilities;', { base: process.cwd() });
    const style = document.createElement('style');
    style.textContent = tailwind.build(buttons.flatMap(button => [...button.classList]));
    document.head.append(style);

    for (const name of ['Unpressed', 'Pressed']) {
      expect(getComputedStyle(screen.getByRole('button', { name })).transitionProperty).toBe('none');
    }
    for (const name of ['Unchecked', 'Checked']) {
      expect(getComputedStyle(screen.getByRole('radio', { name })).transitionProperty).toBe('none');
    }
    expect(getComputedStyle(screen.getByRole('button', { name: 'Plain' })).transitionProperty).toBe('color');

    style.remove();
  });

  // A filled variant covers what is behind it — card text, a list row, the pill it is
  // stacked over. Answering a state by dropping its own alpha (`bg-foreground/75`) turns
  // the button into a window exactly when the pointer arrives, so every state resolves to
  // an opaque rung instead. Translucent variants are excluded on purpose: `ghost` has
  // no fill of its own and is a state layer by design.
  it.each(['primary', 'destructive'] as const)('keeps the %s fill opaque in every state', variant => {
    const alphaModified = buttonVariants({ variant })
      .split(' ')
      .filter(className => /(^|:)bg-[\w-]+\/\d+$/.test(className));

    expect(alphaModified).toEqual([]);
  });

  it('preserves an explicit submit type', () => {
    render(<Button type="submit">Save</Button>);
    expect(screen.getByRole('button', { name: 'Save' }).getAttribute('type')).toBe('submit');
  });

  // The removed `as` API still has to navigate. Without the shim a Button given
  // `as={Link}` renders a plain <button>, which looks fine and silently stops linking.
  it('still renders a link for a call site on the removed as API', () => {
    render(
      <Button as="a" href="/agents" target="_blank">
        Agents
      </Button>,
    );

    const link = screen.getByRole('link', { name: 'Agents' });
    expect(link.getAttribute('href')).toBe('/agents');
    expect(link.getAttribute('target')).toBe('_blank');
  });

  it('prefers render over the deprecated as API', () => {
    render(
      <Button as="a" href="/old" render={<a href="/new" />}>
        Agents
      </Button>,
    );

    expect(screen.getByRole('link', { name: 'Agents' }).getAttribute('href')).toBe('/new');
  });

  // One icon step per control step. Before this, the same nominal size rendered a
  // 20px, 16px, or 15.39px icon depending on whether it arrived as an icon-mode
  // child, the `icon` prop, or a bare SVG.
  it.each([
    ['sm', 'icon-sm'],
    ['md', 'icon-md'],
    ['lg', 'icon-lg'],
  ] as const)('sizes the %s icon the same through every path', (textSize, iconSize) => {
    const { container } = render(
      <>
        <Button size={iconSize} aria-label="icon mode">
          <svg />
        </Button>
        <Button size={textSize} icon={<svg />}>
          label
        </Button>
      </>,
    );

    const slots = [...container.querySelectorAll('span[class*="size-icon"]')];
    expect(slots).toHaveLength(2);
    expect(new Set(slots.map(slot => slot.className)).size).toBe(1);
  });

  describe('iconEnd prop', () => {
    it('renders the icon inside an <Icon> slot after the label', () => {
      render(
        <Button iconEnd={<svg data-testid="arrow" />} size="sm">
          Open portal
        </Button>,
      );

      const button = screen.getByRole('button', { name: 'Open portal' });
      const slot = button.querySelector('[data-slot="button-icon-end"]');
      expect(slot?.contains(screen.getByTestId('arrow'))).toBe(true);
      expect(button.lastElementChild).toBe(slot);
    });

    it('is ignored in icon-mode sizes', () => {
      render(
        <Button size="icon-md" iconEnd={<svg data-testid="ignored" />} aria-label="Close">
          <svg data-testid="child" />
        </Button>,
      );
      expect(screen.queryByTestId('ignored')).toBeNull();
    });
  });

  describe('link variant', () => {
    function RouterLink({ to, ...props }: { to: string; className?: string; children?: React.ReactNode }) {
      return <a href={to} {...props} />;
    }

    it('renders a router link with its label in its own slot', () => {
      render(
        <Button variant="link" render={<RouterLink to="/usage" />}>
          View usage
        </Button>,
      );

      const link = screen.getByRole('link', { name: 'View usage' });
      expect(link.getAttribute('href')).toBe('/usage');
      expect(link.querySelector('[data-slot="button-label"]')?.textContent).toBe('View usage');
    });

    it('keeps the label before a trailing icon', () => {
      render(
        <Button variant="link" render={<a href="#" />} iconEnd={<svg data-testid="arrow" />}>
          Open billing portal
        </Button>,
      );

      const link = screen.getByRole('link', { name: 'Open billing portal' });
      expect(link.firstElementChild?.getAttribute('data-slot')).toBe('button-label');
      expect(link.lastElementChild?.contains(screen.getByTestId('arrow'))).toBe(true);
    });

    it('renders an icon-mode size as a text link rather than an icon button', () => {
      render(
        <Button variant="link" size="icon-sm" render={<a href="#" />}>
          Docs
        </Button>,
      );

      const link = screen.getByRole('link', { name: 'Docs' });
      expect(link.hasAttribute('data-shape')).toBe(false);
      expect(link.querySelector('[data-slot="button-label"]')?.textContent).toBe('Docs');
    });

    it('renders a real button when there is no link to follow', () => {
      const onClick = vi.fn();
      render(
        <Button variant="link" onClick={onClick}>
          Change size
        </Button>,
      );

      const button = screen.getByRole('button', { name: 'Change size' });
      expect(button.tagName).toBe('BUTTON');
      expect(button.querySelector('[data-slot="button-label"]')?.textContent).toBe('Change size');
      fireEvent.click(button);
      expect(onClick).toHaveBeenCalledTimes(1);
    });

    it('keeps a disabled link an anchor with its href', () => {
      render(
        <Button variant="link" disabled render={<a href="/usage" />}>
          View usage
        </Button>,
      );

      const link = screen.getByRole('link', { name: 'View usage' });
      expect(link.getAttribute('href')).toBe('/usage');
      expect(link.getAttribute('aria-disabled')).toBe('true');

      const clickEvent = new MouseEvent('click', { bubbles: true, cancelable: true });
      link.dispatchEvent(clickEvent);
      expect(clickEvent.defaultPrevented).toBe(true);
    });
  });

  describe('icon prop', () => {
    it('renders the icon inside an <Icon> slot before the label', () => {
      render(
        <Button icon={<svg data-testid="icon" />} size="sm">
          Add item
        </Button>,
      );

      const button = screen.getByRole('button', { name: 'Add item' });
      const slot = button.querySelector('[data-slot="button-icon"]');
      expect(slot).not.toBeNull();
      expect(slot?.contains(screen.getByTestId('icon'))).toBe(true);
      expect(button.firstElementChild).toBe(slot);
    });

    it('does not render a slot when no icon is provided', () => {
      render(<Button>Plain</Button>);
      expect(screen.getByRole('button').querySelector('[data-slot="button-icon"]')).toBeNull();
    });

    it('is ignored in icon-mode sizes', () => {
      render(
        <Button size="icon-md" icon={<svg data-testid="ignored" />} aria-label="Close">
          <svg data-testid="child" />
        </Button>,
      );
      const button = screen.getByRole('button', { name: 'Close' });
      expect(button.querySelector('[data-slot="button-icon"]')).toBeNull();
      expect(screen.queryByTestId('ignored')).toBeNull();
      expect(screen.getByTestId('child')).toBeTruthy();
    });

    it('does not derive aria-label from tooltip when a label is present', () => {
      render(
        <TooltipProvider>
          <Button icon={<svg />} tooltip="Add a new item">
            Add
          </Button>
        </TooltipProvider>,
      );
      expect(screen.getByRole('button', { name: 'Add' }).getAttribute('aria-label')).toBeNull();
    });

    it('names an icon-only button from its tooltip when the size is forwarded as a text size', () => {
      const size: ButtonSize = 'sm';
      render(
        <TooltipProvider>
          <Button size={size} tooltip="Close panel">
            <svg />
          </Button>
        </TooltipProvider>,
      );
      expect(screen.getByRole('button', { name: 'Close panel' })).toBeTruthy();
    });

    it('keeps the visible label as the name when the label sits inside a fragment', () => {
      render(
        <TooltipProvider>
          <Button tooltip="More options">
            <>
              <svg />
              Save
            </>
          </Button>
        </TooltipProvider>,
      );
      expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy();
    });

    it('keeps the visible label as the name when the label sits inside an element', () => {
      render(
        <TooltipProvider>
          <Button tooltip="Clear selection">
            <span>3 selected</span>
          </Button>
        </TooltipProvider>,
      );
      expect(screen.getByRole('button', { name: '3 selected' })).toBeTruthy();
    });
  });

  // Stand-in for react-router's Link: navigates from `to`, not `href`.
  const RouterLink = React.forwardRef<HTMLAnchorElement, { to?: string; children?: React.ReactNode }>(
    ({ to, children, ...rest }, ref) => (
      <a ref={ref} href={to} data-router-link {...rest}>
        {children}
      </a>
    ),
  );

  describe('deprecated as API', () => {
    it('passes `to` through to a router link', () => {
      render(
        <Button as={RouterLink} to="/agents">
          Agents
        </Button>,
      );
      const link = screen.getByRole('link', { name: 'Agents' });
      expect(link.getAttribute('href')).toBe('/agents');
      expect(link.hasAttribute('data-router-link')).toBe(true);
    });

    it('does not leak a `to` attribute onto a plain anchor', () => {
      const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
      render(
        <Button as="a" href="/agents">
          Agents
        </Button>,
      );
      const link = screen.getByRole('link', { name: 'Agents' });
      expect(link.hasAttribute('to')).toBe(false);
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('keeps onClick working through the shim', () => {
      const onClick = vi.fn();
      render(
        <Button as="a" href="/agents" onClick={onClick}>
          Agents
        </Button>,
      );
      screen.getByRole('link', { name: 'Agents' }).click();
      expect(onClick).toHaveBeenCalledTimes(1);
    });
  });
  describe('form submission', () => {
    it('submits its form when no type is set, as a native button does', () => {
      const onSubmit = vi.fn(e => e.preventDefault());
      render(
        <Form onSubmit={onSubmit}>
          <Button>Save</Button>
        </Form>,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    it('does not submit when the caller opts out with type="button"', () => {
      const onSubmit = vi.fn(e => e.preventDefault());
      render(
        <Form onSubmit={onSubmit}>
          <Button type="button">Cancel</Button>
        </Form>,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it('does not submit from a link-styled button without a type', () => {
      const onSubmit = vi.fn(e => e.preventDefault());
      render(
        <Form onSubmit={onSubmit}>
          <Button variant="link">Try again</Button>
          <Button variant="link" type="submit">
            Save
          </Button>
        </Form>,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      expect(onSubmit).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    it('keeps the native submit default on the deprecated as API', () => {
      const onSubmit = vi.fn(e => e.preventDefault());
      render(
        <Form onSubmit={onSubmit}>
          <Button variant="link" as="button">
            Save
          </Button>
        </Form>,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });
  });
  describe('link renders', () => {
    it('renders an anchor without a Base UI button warning', () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      render(<Button render={<a href="/docs" />}>Docs</Button>);
      const link = screen.getByRole('link', { name: 'Docs' });
      expect(link.getAttribute('href')).toBe('/docs');
      expect(link.getAttribute('role')).toBeNull();
      const messages = [...err.mock.calls, ...warn.mock.calls].map(c => String(c[0])).join(' ');
      expect(messages).not.toContain('nativeButton');
      err.mockRestore();
      warn.mockRestore();
    });

    it('keeps the class from the rendered element alongside the recipe', () => {
      render(
        <Button render={<a href="/docs" className="custom-link" />} className="from-caller">
          Docs
        </Button>,
      );
      const cls = screen.getByRole('link', { name: 'Docs' }).className;
      expect(cls).toContain('custom-link');
      expect(cls).toContain('from-caller');
    });

    it('detects a router link by its `to` prop', () => {
      render(<Button render={<RouterLink to="/agents" />}>Agents</Button>);
      expect(screen.getByRole('link', { name: 'Agents' }).getAttribute('href')).toBe('/agents');
    });

    it('prevents a disabled anchor from activating', () => {
      const onClick = vi.fn();
      render(
        <Button disabled render={<a href="/docs" onClick={onClick} />}>
          Docs
        </Button>,
      );
      const link = screen.getByText('Docs');

      expect(link.getAttribute('href')).toBeNull();
      expect(link.getAttribute('aria-disabled')).toBe('true');
      expect(link.className).toContain('aria-disabled:pointer-events-none');
      fireEvent.click(link);
      expect(onClick).not.toHaveBeenCalled();
      expect(fireEvent.keyDown(link, { key: 'Enter' })).toBe(false);
    });

    it('prevents a disabled router link from activating', () => {
      render(
        <Button disabled render={<RouterLink to="/agents" />}>
          Agents
        </Button>,
      );
      const link = screen.getByText('Agents');

      expect(link.getAttribute('href')).toBeNull();
      expect(link.getAttribute('aria-disabled')).toBe('true');
      expect(fireEvent.keyDown(link, { key: ' ' })).toBe(false);
    });

    it('still routes a real button through Base UI', () => {
      render(<Button render={<button type="submit" />}>Save</Button>);
      expect(screen.getByRole('button', { name: 'Save' }).getAttribute('type')).toBe('submit');
    });
  });

  describe('loading', () => {
    it('blocks the click for itself and for a clickable row behind it', () => {
      const onClick = vi.fn();
      const onRowClick = vi.fn();
      render(
        <div onClick={onRowClick}>
          <Button loading onClick={onClick}>
            Save
          </Button>
        </div>,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(onClick).not.toHaveBeenCalled();
      expect(onRowClick).not.toHaveBeenCalled();
    });

    it('does not submit its form a second time', () => {
      const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
      render(
        <form onSubmit={onSubmit}>
          <Button type="submit" loading>
            Save
          </Button>
        </form>,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it('keeps focus when the click that started it also disables the button', () => {
      const { rerender } = render(<Button>Save</Button>);
      const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });
      button.focus();
      rerender(
        <Button loading disabled>
          Save
        </Button>,
      );
      expect(screen.getByRole('button', { name: 'Save' })).toBe(button);
      expect(button.disabled).toBe(false);
      expect(document.activeElement).toBe(button);
    });

    it('does not open the menu it triggers', () => {
      render(
        <DropdownMenu>
          <DropdownMenu.Trigger render={<Button loading>More</Button>} />
          <DropdownMenu.Content>
            <DropdownMenu.Item>Archive</DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu>,
      );
      const button = screen.getByRole('button', { name: 'More' });
      fireEvent.mouseDown(button);
      fireEvent.click(button);
      fireEvent.keyDown(button, { key: 'ArrowDown' });
      expect(screen.queryByRole('menuitem')).toBeNull();
    });

    it('does not run the key handlers of its caller', () => {
      const onKey = vi.fn();
      render(
        <Button loading onKeyDown={onKey} onKeyUp={onKey}>
          Save
        </Button>,
      );
      fireEvent.keyDown(screen.getByRole('button'), { key: 'Enter' });
      fireEvent.keyUp(screen.getByRole('button'), { key: 'Enter' });
      expect(onKey).not.toHaveBeenCalled();
    });

    it.each(['click', 'pointerDown', 'mouseDown', 'keyDown', 'keyUp'] as const)(
      'does not run the %s handler of its render element',
      name => {
        const handler = vi.fn();
        render(
          <Button
            loading
            render={
              <button
                onClick={handler}
                onPointerDown={handler}
                onMouseDown={handler}
                onKeyDown={handler}
                onKeyUp={handler}
              />
            }
          >
            Save
          </Button>,
        );
        fireEvent[name](screen.getByRole('button', { name: 'Save' }), { key: 'Enter' });
        expect(handler).not.toHaveBeenCalled();
      },
    );

    it('does not run the handlers of an element its render function returns', () => {
      const handler = vi.fn();
      render(
        <Button
          loading
          render={props => <button {...props} onClick={handler} onPointerDown={handler} onMouseDown={handler} />}
        >
          Save
        </Button>,
      );
      const button = screen.getByRole('button', { name: 'Save', busy: true });
      fireEvent.pointerDown(button);
      fireEvent.mouseDown(button);
      fireEvent.click(button);
      expect(handler).not.toHaveBeenCalled();
    });

    it('leaves browser and app shortcuts alone while focused', () => {
      render(<Button loading>Save</Button>);
      expect(fireEvent.keyDown(screen.getByRole('button'), { key: 'r', metaKey: true })).toBe(true);
      expect(fireEvent.keyDown(screen.getByRole('button'), { key: 'Escape' })).toBe(true);
      expect(fireEvent.keyDown(screen.getByRole('button'), { key: 'ArrowDown' })).toBe(true);
    });

    it('is busy and unavailable to assistive technology under its own name', () => {
      render(
        <Button loading icon={<svg />}>
          Save
        </Button>,
      );
      const button = screen.getByRole('button', { name: 'Save' });
      expect(button.getAttribute('aria-busy')).toBe('true');
      expect(button.getAttribute('aria-disabled')).toBe('true');
      expect(screen.queryByRole('status')).toBeNull();
    });

    it('names an icon-only button from its tooltip', () => {
      render(
        <TooltipProvider>
          <Button loading size="icon-md" tooltip="Refresh">
            <svg />
          </Button>
        </TooltipProvider>,
      );
      expect(screen.getByRole('button', { name: 'Refresh' }).querySelector('.spinner')).not.toBeNull();
    });

    it.each([
      ['the leading icon', { icon: <svg data-testid="icon" /> }, 'button-icon'],
      ['the trailing icon', { iconEnd: <svg data-testid="icon" /> }, 'button-icon-end'],
      ['the leading icon when there are two', { icon: <svg data-testid="icon" />, iconEnd: <svg /> }, 'button-icon'],
    ])('puts the loader in place of %s', (_name, icons, slot) => {
      const { container } = render(
        <Button loading {...icons}>
          Save
        </Button>,
      );
      const loaders = container.querySelectorAll('.spinner');
      expect(loaders).toHaveLength(1);
      expect(loaders[0].parentElement?.getAttribute('data-slot')).toBe(slot);
      expect(loaders[0].parentElement).toBe(screen.getByTestId('icon').parentElement);
    });

    it('adds the loader before the label of a button without an icon', () => {
      render(<Button loading>Save</Button>);
      const button = screen.getByRole('button', { name: 'Save' });
      expect(button.firstElementChild?.querySelector('.spinner')).not.toBeNull();
      expect(button.textContent).toBe('Save');
    });

    it('keeps a loading link a link and stops it from navigating', () => {
      const onClick = vi.fn();
      render(
        <Button loading onClick={onClick} render={<RouterLink to="/agents" />}>
          Agents
        </Button>,
      );
      const link = screen.getByRole('link', { name: 'Agents' });
      expect(link.getAttribute('href')).toBe('/agents');
      expect(link.getAttribute('aria-busy')).toBe('true');
      expect(fireEvent.click(link)).toBe(false);
      expect(onClick).not.toHaveBeenCalled();
    });
  });

  describe('deprecated prefetch', () => {
    it('forwards prefetch to the legacy element', () => {
      const seen: Record<string, unknown> = {};
      const Probe = React.forwardRef<HTMLAnchorElement, Record<string, unknown>>((props, ref) => {
        Object.assign(seen, props);
        return <a ref={ref} href={String(props.href ?? '')} {...{}} />;
      });
      render(
        <Button as={Probe} href="/x" prefetch={false}>
          x
        </Button>,
      );
      expect(seen.prefetch).toBe(false);
    });
  });
});
