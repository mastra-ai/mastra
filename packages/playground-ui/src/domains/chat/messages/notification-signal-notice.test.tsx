// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { NotificationSignalNotice } from './notification-signal-notice';
import type { SignalData } from './signal-data';

afterEach(() => cleanup());

describe('NotificationSignalNotice', () => {
  describe('when the signal contains complete notification metadata', () => {
    const signal = {
      type: 'notification',
      contents: [
        { type: 'text', text: 'Studio crashes when I open a workflow' },
        { type: 'text', text: 'Opening any workflow shows a blank page.' },
      ],
      metadata: {
        notification: {
          signal: 'notification',
          source: 'github',
          kind: 'issue-opened',
          priority: 'urgent',
          status: 'delivered',
          pending: 0,
        },
      },
    } satisfies SignalData;

    it.each([
      ['renders the source and kind as the title', 'github / issue-opened'],
      ['renders the priority metadata', 'urgent'],
      ['renders the status metadata', 'delivered'],
      ['keeps a zero pending count visible', '0 pending'],
    ] as const)('%s', (_title, input) => {
      render(<NotificationSignalNotice signal={signal} />);

      expect(screen.getByText(input)).not.toBeNull();
    });

    it('renders every text content part once opened', () => {
      render(<NotificationSignalNotice signal={signal} />);
      fireEvent.click(screen.getByRole('button', { name: /github \/ issue-opened/ }));

      expect(
        screen.getByText('Studio crashes when I open a workflow Opening any workflow shows a blank page.'),
      ).not.toBeNull();
    });
  });

  describe('when notification metadata is provided through attributes', () => {
    const signal = {
      type: 'notification',
      contents: 'A workflow mention needs attention.',
      attributes: {
        source: 'slack',
        kind: 'mention',
        priority: 'medium',
        status: 'seen',
        pending: 3,
      },
    } satisfies SignalData;

    it.each([
      ['uses the attribute title fallback', 'slack / mention'],
      ['uses the attribute priority fallback', 'medium'],
      ['uses the attribute status fallback', 'seen'],
      ['uses the attribute pending-count fallback', '3 pending'],
    ] as const)('%s', (_title, input) => {
      render(<NotificationSignalNotice signal={signal} />);

      expect(screen.getByText(input)).not.toBeNull();
    });
  });

  describe('when content includes empty and unsupported parts', () => {
    const signal = {
      type: 'notification',
      contents: [
        { type: 'text', text: 'First visible line' },
        { type: 'text', text: '' },
        { type: 'file', data: 'ignored' },
        { type: 'text', text: 'Second visible line' },
      ],
    } satisfies SignalData;

    it('preserves visible text without adding blank separators', () => {
      render(<NotificationSignalNotice signal={signal} />);

      expect(screen.getByText('First visible line Second visible line').textContent).toBe(
        'First visible line\nSecond visible line',
      );
    });
  });

  describe('when attribute metadata contains empty strings', () => {
    const signal = {
      type: 'notification',
      contents: 'The notification body remains visible.',
      attributes: { priority: '', status: '', pending: '' },
    } satisfies SignalData;

    it('does not render empty metadata labels', () => {
      const { container } = render(<NotificationSignalNotice signal={signal} />);

      expect(container.textContent).toBe('NotificationThe notification body remains visible.');
    });
  });

  describe('when the signal is a notification summary', () => {
    const signal = {
      type: 'notification',
      tagName: 'notification-summary',
      contents: 'github: 2',
      attributes: { priority: 'high', pending: 2 },
    } satisfies SignalData;

    it('renders the summary title', () => {
      render(<NotificationSignalNotice signal={signal} />);

      expect(screen.getByText('Notification summary')).not.toBeNull();
    });

    it('renders the summary body', () => {
      render(<NotificationSignalNotice signal={signal} />);

      expect(screen.getByText('github: 2')).not.toBeNull();
    });
  });

  describe('when the signal has no displayable content or metadata', () => {
    const signal = {
      type: 'notification',
      contents: [{ type: 'file', data: 'ignored' }],
    } satisfies SignalData;

    it('renders only the fallback title', () => {
      const { container } = render(<NotificationSignalNotice signal={signal} />);

      expect(container.textContent).toBe('Notification');
    });
  });
  describe('when the signal is an MCP event occurrence', () => {
    const signal = {
      type: 'notification',
      contents: 'tickets emitted ticket.created',
      attributes: {
        source: 'mcp-events',
        kind: 'mcp-event',
        server: 'tickets',
        event: 'ticket.created',
        priority: 'medium',
        status: 'delivered',
      },
    } satisfies SignalData;

    it('titles it with the server and event', () => {
      render(<NotificationSignalNotice signal={signal} />);

      expect(screen.getByText('tickets: ticket.created')).not.toBeNull();
      expect(screen.queryByText('mcp-events / mcp-event')).toBeNull();
    });

    it('keeps the priority and status badges', () => {
      render(<NotificationSignalNotice signal={signal} />);

      expect(screen.getByText('medium')).not.toBeNull();
      expect(screen.getByText('delivered')).not.toBeNull();
    });

    it('labels the opened body as untrusted', () => {
      render(<NotificationSignalNotice signal={signal} />);
      expect(screen.queryByText('Untrusted event data from the MCP server')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /tickets: ticket\.created/ }));

      expect(screen.getByText('Untrusted event data from the MCP server')).not.toBeNull();
      expect(screen.getAllByText('tickets emitted ticket.created')).toHaveLength(2);
    });

    it('shows no gap badge', () => {
      render(<NotificationSignalNotice signal={signal} />);

      expect(screen.queryByText('gap')).toBeNull();
    });
  });

  describe('when the MCP event occurrence followed a gap', () => {
    const signal = {
      type: 'notification',
      contents: 'tickets emitted ticket.created',
      attributes: {
        source: 'mcp-events',
        kind: 'mcp-event',
        server: 'tickets',
        event: 'ticket.created',
        truncated: true,
      },
    } satisfies SignalData;

    it('marks it with a gap badge that explains the gap', () => {
      render(<NotificationSignalNotice signal={signal} />);

      expect(screen.getByText('gap')).not.toBeNull();
      expect(screen.getByText('Gap: events may have been skipped')).not.toBeNull();
    });
  });

  describe('when the MCP event subscription ended', () => {
    const signal = {
      type: 'notification',
      contents: 'Subscription to tickets ticket.created ended',
      metadata: {
        notification: {
          signal: 'notification',
          source: 'mcp-events',
          kind: 'mcp-event-subscription-ended',
          priority: 'high',
        },
      },
      attributes: { server: 'tickets', event: 'ticket.created' },
    } satisfies SignalData;

    it('titles it as an ended subscription', () => {
      render(<NotificationSignalNotice signal={signal} />);

      expect(screen.getByText('tickets: ticket.created (subscription ended)')).not.toBeNull();
      expect(screen.getByText('high')).not.toBeNull();
    });
  });

  describe('when the notification is a Connect event', () => {
    // Shaped like the signal Mastra core builds from a managed agent's Connect notification.
    const connectSignal = (kind: string, metadata: Record<string, unknown>) =>
      ({
        type: 'notification',
        contents: 'linear Issue.update for subscription s1.',
        metadata: {
          ...metadata,
          notification: { signal: 'notification', source: 'connect', kind, priority: 'high', status: 'delivered' },
        },
      }) satisfies SignalData;

    it.each([
      [
        'names the provider and event type',
        'linear:Issue.update',
        { provider: 'linear', eventType: 'Issue.update' },
        'Linear: Issue.update',
      ],
      [
        'uses the known spelling of a provider',
        'github:pull_request.opened',
        { provider: 'github', eventType: 'pull_request.opened' },
        'GitHub: pull_request.opened',
      ],
      [
        "capitalizes a provider it doesn't know",
        'notion:page.updated',
        { provider: 'notion', eventType: 'page.updated' },
        'Notion: page.updated',
      ],
      [
        'says when the handler failed',
        'connect:handler_error',
        { provider: 'linear', eventType: 'Issue.update' },
        'Linear: Issue.update (handler failed)',
      ],
      ['reads the kind when the metadata has no provider', 'linear:Issue.update', {}, 'Linear: Issue.update'],
    ] as const)('%s', (_title, kind, metadata, title) => {
      render(<NotificationSignalNotice signal={connectSignal(kind, metadata)} />);

      expect(screen.getByText(title)).not.toBeNull();
      expect(screen.queryByText(/^connect \//)).toBeNull();
    });
  });
});
