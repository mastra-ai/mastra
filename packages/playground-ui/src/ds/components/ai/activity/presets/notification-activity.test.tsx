// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { NotificationActivity } from './notification-activity';

afterEach(cleanup);

describe('NotificationActivity', () => {
  describe('when a short message has a link', () => {
    it('keeps the full message available in the expanded body', () => {
      const message = 'The production deployment failed. Please check the logs.';
      render(
        <NotificationActivity
          label="github"
          message={message}
          link={{ href: 'https://github.com/mastra-ai/mastra', label: 'Open on GitHub' }}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /github/ }));

      const link = screen.getByRole('link', { name: /^Open on GitHub: The production deployment failed/ });
      if (!link.parentElement) throw new Error('Notification body is missing');
      expect(within(link.parentElement).getByText(message)).toBeTruthy();
    });
  });

  describe('when it carries a priority, a status and a pending count', () => {
    it('reads them in the line, before the message', () => {
      render(
        <NotificationActivity
          label="github"
          message="A reviewer requested changes on the pull request, and two more reviews are waiting."
          priority="urgent"
          status="open"
          pending="2"
        />,
      );

      expect(
        screen.getByRole('button', { name: /^github\s*urgent\s*open\s*2 pending\s*A reviewer requested changes/ }),
      ).toBeTruthy();
    });
  });

  describe('when a short message has no link', () => {
    it('shows the message without a redundant disclosure', () => {
      render(<NotificationActivity label="github" message="Deployment finished." />);

      expect(screen.getByText('Deployment finished.')).toBeTruthy();
      expect(screen.queryByRole('button')).toBeNull();
    });
  });
});
