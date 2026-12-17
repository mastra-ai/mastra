// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { TooltipProvider } from '../../../Tooltip';
import { ActivityWorkingDirectory } from '../activity';
import { SignalActivity } from './signal-activity';

afterEach(cleanup);

describe('SignalActivity', () => {
  it('wraps a message the line holds whole, since it has no body to open', () => {
    render(<SignalActivity kind="state" label="factory-environment" message="1 repository at /workspace" />);

    const message = screen.getByText('1 repository at /workspace');
    expect(message.classList).not.toContain('truncate');
    expect(message.classList).toContain('break-words');
  });

  it('reads a message in the line as written, while its detail reads relative to the working directory', () => {
    render(
      <ActivityWorkingDirectory path="/workspace">
        <SignalActivity kind="state" label="factory-environment" message="1 repository at /workspace" />
        <SignalActivity kind="reminder" label="system-reminder" detail="/workspace/AGENTS.md" message="" />
      </ActivityWorkingDirectory>,
    );

    expect(screen.getByText('1 repository at /workspace')).toBeTruthy();
    expect(screen.getByText('AGENTS.md')).toBeTruthy();
  });

  it('stays a plain line when the message is empty, with its detail read whole in the line', () => {
    render(<SignalActivity kind="reminder" label="system-reminder" detail="/workspace/notes/today.md" message="" />);

    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('/workspace/notes/today.md').classList).not.toContain('truncate');
  });

  it('opens onto the whole detail, which the line may cut, above the message', () => {
    const path = '/workspace/packages/playground-ui/src/domains/chat/messages/system-reminder-badge.tsx';
    render(<SignalActivity kind="reminder" label="system-reminder" detail={path} message={'Line one\nLine two'} />);

    expect(screen.getAllByText(path)).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /System reminder/ }));

    expect(screen.getAllByText(path)).toHaveLength(2);
    expect(screen.getByText(/Line one/)).toBeTruthy();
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
