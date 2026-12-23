// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeleteSessionDialog } from './delete-session-dialog';
import { RenameSessionDialog } from './rename-session-dialog';
import { SessionGroupList } from './session-group-list';
import type { SessionGroup } from './session-nav-item';
import { SessionNavRow } from './session-nav-row';
import { SidebarProvider } from '@/ds/components/Sidebar';

afterEach(cleanup);

const NOW = new Date().toISOString();

describe('SessionNavRow', () => {
  it('links the session and names the belt when it waits on approval', () => {
    render(
      <SidebarProvider>
        <SessionNavRow
          name="Fix login"
          url="/sessions/login"
          active={false}
          status="ready"
          pinned={false}
          onPinChange={() => {}}
          updatedAt={NOW}
        />
      </SidebarProvider>,
    );

    expect(screen.getByRole('link', { name: /Fix login/ }).getAttribute('href')).toBe('/sessions/login');
    expect(screen.getByRole('status', { name: 'Fix login waiting on you' })).toBeTruthy();
  });

  it('pins from the actions menu', async () => {
    const user = userEvent.setup();
    const onPinChange = vi.fn();
    render(
      <SidebarProvider>
        <SessionNavRow
          name="Fix login"
          url="/sessions/login"
          active={false}
          pinned={false}
          onPinChange={onPinChange}
          updatedAt={NOW}
          menu={{ onRename: () => {}, onDelete: () => {} }}
        />
      </SidebarProvider>,
    );

    await user.click(screen.getByRole('button', { name: /Fix login/ }));
    await user.click(await screen.findByRole('menuitem', { name: /^Pin/ }));
    expect(onPinChange).toHaveBeenCalledWith(true);
  });
});

describe('RenameSessionDialog', () => {
  it('submits the trimmed title', async () => {
    const user = userEvent.setup();
    const onRename = vi.fn(() => Promise.resolve());
    const onClose = vi.fn();
    render(<RenameSessionDialog name="Fix login" onRename={onRename} onClose={onClose} />);

    const input = screen.getByRole('textbox');
    await user.clear(input);
    await user.type(input, '  Fix the login redirect  {Enter}');
    expect(onRename).toHaveBeenCalledWith('Fix the login redirect');
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });
});

describe('DeleteSessionDialog', () => {
  it('confirms the delete', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(<DeleteSessionDialog name="Fix login" pending={false} onCancel={() => {}} onConfirm={onConfirm} />);

    await user.click(screen.getByRole('button', { name: /Delete/ }));
    expect(onConfirm).toHaveBeenCalled();
  });
});

describe('SessionGroupList', () => {
  it('offers show more when the group has rows past the window', async () => {
    const user = userEvent.setup();
    const onShowMore = vi.fn();
    const group: SessionGroup<string> = {
      key: 'all',
      label: 'All',
      icon: 'all',
      total: 8,
      rows: ['a', 'b', 'c', 'd', 'e'],
    };
    render(
      <SidebarProvider>
        <SessionGroupList
          group={group}
          showHeader={false}
          rowKey={row => row}
          renderRow={row => <li>{row}</li>}
          onShowMore={onShowMore}
          onShowLess={() => {}}
        />
      </SidebarProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Show 3 more' }));
    expect(onShowMore).toHaveBeenCalled();
  });
});
