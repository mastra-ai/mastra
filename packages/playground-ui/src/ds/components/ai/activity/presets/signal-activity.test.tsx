// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { TooltipProvider } from '../../../Tooltip';
import { SignalActivity } from './signal-activity';

afterEach(cleanup);

describe('SignalActivity', () => {
  it('wraps a message the line holds whole, since it has no body to open', () => {
    render(<SignalActivity kind="state" label="factory-environment" message="1 repository at /workspace" />);

    const message = screen.getByText('1 repository at /workspace');
    expect(message.classList).not.toContain('truncate');
    expect(message.classList).toContain('break-words');
  });

  it('opens onto the message with a copy for it when copyable', () => {
    render(
      <TooltipProvider>
        <SignalActivity
          kind="state"
          label="knowledge-scopes"
          message={'Refunds\nEscalation process\n'}
          copyable
          defaultOpen
        />
      </TooltipProvider>,
    );

    expect(screen.getByRole('group', { name: 'Signal: Knowledge scopes' })).toBeTruthy();
    expect(
      screen.getByText('Refunds Escalation process', { normalizer: text => text.replace(/\s+/g, ' ') }),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy to clipboard' })).toBeTruthy();
  });
});
