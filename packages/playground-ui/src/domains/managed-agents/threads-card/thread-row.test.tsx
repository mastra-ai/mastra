// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { forwardRef } from 'react';
import type { AnchorHTMLAttributes } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ThreadRow } from './thread-row';
import { LinkComponentProvider } from '@/lib/framework';
import { stubLinkPaths, TestLinkProvider } from '@/test/link-provider';

afterEach(cleanup);

describe('ThreadRow', () => {
  it('marks a private thread with a lock', () => {
    render(
      <TestLinkProvider>
        <ul>
          <ThreadRow href="#a" title="Deal desk" updated="4m" agents={[{ id: 'kit', name: 'Kit' }]} private />
        </ul>
      </TestLinkProvider>,
    );

    expect(screen.getByRole('img', { name: 'Private' })).toBeTruthy();
  });

  it('shows no lock on a shared thread', () => {
    render(
      <TestLinkProvider>
        <ul>
          <ThreadRow href="#a" title="Deal desk" updated="4m" agents={[{ id: 'kit', name: 'Kit' }]} />
        </ul>
      </TestLinkProvider>,
    );

    expect(screen.queryByRole('img', { name: 'Private' })).toBeNull();
  });

  it('marks where a thread started and who shared it', () => {
    render(
      <TestLinkProvider>
        <ul>
          <ThreadRow
            href="#a"
            title="#sales: Umbrella"
            updated="2m"
            agents={[{ id: 'kit', name: 'Kit' }]}
            origin="slack"
          />
          <ThreadRow
            href="#b"
            title="Pipeline review"
            updated="9:00"
            agents={[{ id: 'kit', name: 'Kit' }]}
            origin="schedule"
          />
          <ThreadRow
            href="#c"
            title="Deal desk"
            updated="12m"
            agents={[{ id: 'kit', name: 'Kit' }]}
            owner={{ name: 'Abhi' }}
          />
        </ul>
      </TestLinkProvider>,
    );

    expect(screen.getByRole('img', { name: 'From Slack' })).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Scheduled run' })).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Shared by Abhi' })).toBeTruthy();
  });

  it('names every agent in the stack on hover', async () => {
    render(
      <TestLinkProvider>
        <ul>
          <ThreadRow
            href="#a"
            title="Deal desk"
            updated="4m"
            agents={[
              { id: 'ada', name: 'Ada', avatar: '/ada.png' },
              { id: 'dev', name: 'Dev' },
              { id: 'dex', name: 'Dex' },
            ]}
          />
        </ul>
      </TestLinkProvider>,
    );

    await userEvent.hover(screen.getByRole('img', { name: 'Ada, Dev, Dex' }));

    expect((await screen.findByRole('tooltip')).textContent).toContain('Ada, Dev, Dex');
  });

  it('shows no agent marker when none of the agents is known', () => {
    render(
      <TestLinkProvider>
        <ul>
          <ThreadRow href="#a" title="Deal desk" updated="4m" agents={[]} />
        </ul>
      </TestLinkProvider>,
    );

    expect(screen.queryByRole('img')).toBeNull();
    expect(document.querySelector('[data-slot="avatar-group"]')).toBeNull();
  });

  it('opens a thread through the app router instead of reloading the page', () => {
    const navigate = vi.fn();
    const RouterLink = forwardRef<HTMLAnchorElement, AnchorHTMLAttributes<HTMLAnchorElement>>(function RouterLink(
      { href, onClick, ...props },
      ref,
    ) {
      return (
        <a
          ref={ref}
          href={href}
          onClick={event => {
            onClick?.(event);
            event.preventDefault();
            navigate(href);
          }}
          {...props}
        />
      );
    });
    render(
      <LinkComponentProvider Link={RouterLink} navigate={navigate} paths={stubLinkPaths}>
        <ul>
          <ThreadRow href="/threads/desk" title="Deal desk" updated="4m" agents={[{ id: 'kit', name: 'Kit' }]} />
        </ul>
      </LinkComponentProvider>,
    );

    fireEvent.click(screen.getByRole('link', { name: /Deal desk/ }));

    expect(navigate).toHaveBeenCalledWith('/threads/desk');
  });
});
