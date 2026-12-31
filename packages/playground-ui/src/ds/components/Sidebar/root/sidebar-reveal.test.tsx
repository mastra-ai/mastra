// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { Panel } from 'react-resizable-panels';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Sidebar, SidebarProvider } from '../index';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { ThinkingLevelRamp } from '@/ds/components/ThinkingLevel';
import { AppShell } from '@/ds/new/layout/app-shell';
import { PanelGroup } from '@/lib/resize/panel-group';
import { PanelSeparator } from '@/lib/resize/separator';
import '@/test/inert-resize-observer';

const PANEL_WIDTH = 300;

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: true,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
});

afterEach(() => cleanup());

const navigationSidebar = (
  <Sidebar>
    <Sidebar.Nav>
      <Sidebar.NavList>
        <Sidebar.NavLink link={{ name: 'Agents', url: '/agents' }} />
      </Sidebar.NavList>
    </Sidebar.Nav>
  </Sidebar>
);

function app(page: ReactNode, sidebar: ReactNode, banner?: ReactNode) {
  return (
    <SidebarProvider>
      <AppShell banner={banner} mobileHeader={<Sidebar.MobileTrigger />} sidebar={sidebar}>
        {page}
      </AppShell>
    </SidebarProvider>
  );
}

function renderApp(page: ReactNode = <p>Agent overview</p>, banner?: ReactNode) {
  const view = render(app(page, navigationSidebar, banner));
  const panel = document.querySelector('[data-sidebar-reveal-layer="panel"]');
  if (!panel) throw new Error('Sidebar reveal panel was not rendered');
  Object.defineProperty(panel, 'offsetWidth', { configurable: true, value: PANEL_WIDTH });
  return view;
}

function touch(type: 'touchstart' | 'touchmove' | 'touchend', target: Element, x: number, timeStamp: number, y = 300) {
  // Browsers report a finger landing as a pointer press first, then as a touch.
  if (type === 'touchstart') fireEvent.pointerDown(target, { clientX: x, clientY: y, pointerType: 'touch' });
  const event = new Event(type, { bubbles: true, cancelable: true });
  const point = { identifier: 1, clientX: x, clientY: y };
  Object.defineProperties(event, {
    touches: { value: type === 'touchend' ? [] : [point] },
    changedTouches: { value: [point] },
    timeStamp: { value: timeStamp },
  });
  fireEvent(target, event);
  return event;
}

function swipe(target: Element, moves: Array<[x: number, timeStamp: number]>, release: number) {
  const [[startX]] = moves;
  touch('touchstart', target, startX, 0);
  for (const [x, timeStamp] of moves.slice(1)) touch('touchmove', target, x, timeStamp);
  touch('touchend', target, moves[moves.length - 1][0], release);
}

function swipeRightPastHalfway(target: Element) {
  swipe(
    target,
    [
      [20, 0],
      [30, 16],
      [100, 200],
      [200, 400],
    ],
    420,
  );
}

const navigation = () => screen.queryByRole('dialog', { name: 'Navigation' });
const trigger = () => screen.getByRole('button', { name: 'Open navigation menu' });
const scrim = () => screen.getByRole('button', { name: 'Close navigation menu', hidden: true });

describe('Sidebar mobile reveal', () => {
  describe('when the page is dragged right past halfway and released', () => {
    it('opens navigation', () => {
      renderApp();
      swipeRightPastHalfway(screen.getByText('Agent overview'));

      expect(navigation()).not.toBeNull();
    });
  });

  describe('when the page is dragged right past halfway and then back left before release', () => {
    it('stays closed', () => {
      renderApp();
      swipe(
        screen.getByText('Agent overview'),
        [
          [20, 0],
          [30, 16],
          [250, 300],
          [220, 500],
        ],
        520,
      );

      expect(navigation()).toBeNull();
    });
  });

  describe('when the page is nudged right a few pixels and released', () => {
    it('springs back closed', () => {
      renderApp();
      swipe(
        screen.getByText('Agent overview'),
        [
          [20, 0],
          [30, 16],
          [45, 200],
        ],
        220,
      );

      expect(navigation()).toBeNull();
    });
  });

  describe('when the page is flicked right in a single frame', () => {
    it('opens navigation even though the drag was short', () => {
      renderApp();
      swipe(
        screen.getByText('Agent overview'),
        [
          [20, 0],
          [70, 16],
        ],
        20,
      );

      expect(navigation()).not.toBeNull();
    });
  });

  describe('when the reader scrolls the page vertically', () => {
    it('leaves the scroll to the page and stays closed', () => {
      renderApp();
      const page = screen.getByText('Agent overview');

      touch('touchstart', page, 20, 0, 300);
      const move = touch('touchmove', page, 24, 16, 340);
      touch('touchend', page, 24, 20, 340);

      expect(move.defaultPrevented).toBe(false);
      expect(navigation()).toBeNull();
    });
  });

  describe('when the swipe starts inside a strip that can still scroll left', () => {
    it('scrolls the strip instead of opening navigation', () => {
      renderApp(
        <div data-testid="code-block" style={{ overflowX: 'auto' }}>
          <pre>const answer = 42;</pre>
        </div>,
      );
      const strip = screen.getByTestId('code-block');
      Object.defineProperties(strip, {
        scrollWidth: { configurable: true, value: 600 },
        clientWidth: { configurable: true, value: 300 },
        scrollLeft: { configurable: true, value: 120 },
      });

      touch('touchstart', strip, 20, 0);
      const move = touch('touchmove', strip, 60, 16);
      touch('touchend', strip, 60, 20);

      expect(move.defaultPrevented).toBe(false);
      expect(navigation()).toBeNull();
    });
  });

  describe('when the page is laid out in resizable panels', () => {
    const panels = (
      <PanelGroup>
        <Panel>Agent overview</Panel>
        <PanelSeparator />
        <Panel>Agent settings</Panel>
      </PanelGroup>
    );

    it('opens navigation from a swipe on a panel', () => {
      renderApp(panels);
      swipeRightPastHalfway(screen.getByText('Agent overview'));

      expect(navigation()).not.toBeNull();
    });

    it('leaves a swipe on the resize handle to the panels', () => {
      renderApp(panels);
      swipeRightPastHalfway(screen.getByRole('separator'));

      expect(navigation()).toBeNull();
    });
  });

  describe('when the swipe starts on a slider that lets the page scroll vertically', () => {
    it('moves the slider instead of opening navigation', () => {
      renderApp(
        <ThinkingLevelRamp
          label="Thinking"
          value="low"
          options={[
            { value: 'low', label: 'Low' },
            { value: 'high', label: 'High' },
          ]}
          onChange={vi.fn()}
        />,
      );
      swipeRightPastHalfway(screen.getByText('Low'));

      expect(navigation()).toBeNull();
    });
  });

  describe('when navigation is open and the page strip is flicked left', () => {
    it('closes navigation and returns focus to the menu button', async () => {
      renderApp();
      fireEvent.click(trigger());

      swipe(
        scrim(),
        [
          [290, 0],
          [280, 16],
          [250, 24],
          [220, 32],
        ],
        36,
      );

      expect(navigation()).toBeNull();
      await waitFor(() => expect(document.activeElement).toBe(trigger()));
    });
  });

  describe('when navigation is open and the page is dragged left only partway, held, and released', () => {
    it('closes navigation instead of springing back open', () => {
      renderApp();
      fireEvent.click(trigger());

      swipe(
        scrim(),
        [
          [290, 0],
          [280, 16],
          [240, 200],
          [200, 400],
          [203, 416],
        ],
        700,
      );

      expect(navigation()).toBeNull();
    });
  });

  describe('when navigation is open and Escape is pressed', () => {
    it('closes navigation and returns focus to the menu button', async () => {
      renderApp();
      fireEvent.click(trigger());

      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

      expect(navigation()).toBeNull();
      await waitFor(() => expect(document.activeElement).toBe(trigger()));
    });
  });

  describe('when navigation is open and Escape is pressed in a menu opened from it', () => {
    it('closes the menu and leaves navigation open', async () => {
      render(
        app(
          <p>Agent overview</p>,
          <Sidebar>
            <DropdownMenu>
              <DropdownMenu.Trigger>Workspace</DropdownMenu.Trigger>
              <DropdownMenu.Content aria-label="Workspace">
                <DropdownMenu.Item>Settings</DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu>
          </Sidebar>,
        ),
      );
      fireEvent.click(trigger());
      fireEvent.click(screen.getByRole('button', { name: 'Workspace' }));

      fireEvent.keyDown(await screen.findByRole('menuitem', { name: 'Settings' }), { key: 'Escape' });

      await waitFor(() => expect(screen.queryByRole('menu', { name: 'Workspace' })).toBeNull());
      expect(navigation()).not.toBeNull();
    });
  });

  describe('when navigation is open and Tab runs past either end', () => {
    it('keeps focus cycling inside navigation', async () => {
      const user = userEvent.setup();
      renderApp();
      fireEvent.click(trigger());
      scrim().focus();

      await user.tab();
      expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Agents' }));

      await user.tab({ shift: true });
      expect(document.activeElement).toBe(scrim());
    });
  });

  describe('when navigation is open', () => {
    it('keeps the page behind it out of reach', () => {
      renderApp();
      fireEvent.click(trigger());

      expect(screen.getByText('Agent overview').closest('[inert]')).not.toBeNull();
    });
  });

  describe('when navigation is open while a toast is showing outside the app', () => {
    it('keeps the toast out of reach until navigation closes', () => {
      render(<button type="button">Dismiss toast</button>);
      renderApp();
      const dismiss = screen.getByText('Dismiss toast');

      fireEvent.click(trigger());
      expect(dismiss.closest('[inert]')).not.toBeNull();
      expect(screen.getByRole('link', { name: 'Agents' }).closest('[inert]')).toBeNull();

      fireEvent.click(scrim());
      expect(dismiss.closest('[inert]')).toBeNull();
    });
  });

  describe('when the shell has a banner', () => {
    it('keeps the banner out of reach until navigation closes', () => {
      renderApp(<p>Agent overview</p>, <button type="button">Install app</button>);
      const install = screen.getByRole('button', { name: 'Install app' });

      fireEvent.click(trigger());
      expect(install.closest('[inert]')).not.toBeNull();

      fireEvent.click(scrim());
      expect(install.closest('[inert]')).toBeNull();
    });

    it('opens inside the shell frame, leaving the banner above it uncovered', () => {
      renderApp(<p>Agent overview</p>, <button type="button">Install app</button>);
      const frame = document.querySelector('[data-slot="app-shell-frame"]');

      expect(frame?.contains(screen.getByRole('button', { name: 'Install app' }))).toBe(false);
      for (const layer of ['panel', 'scrim']) {
        const element = document.querySelector(`[data-sidebar-reveal-layer="${layer}"]`);
        expect(element?.closest('[data-sidebar-reveal-container]')).toBe(frame);
      }
    });
  });

  describe('when the app drops the sidebar while navigation is open', () => {
    it('leaves the page usable', () => {
      const { rerender } = renderApp();
      fireEvent.click(trigger());

      rerender(app(<p>Agent overview</p>, undefined));

      expect(screen.getByText('Agent overview').closest('[inert]')).toBeNull();
    });
  });
});
