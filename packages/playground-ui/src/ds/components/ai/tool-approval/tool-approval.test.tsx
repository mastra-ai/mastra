// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActivityAppearanceProvider } from '../activity';
import { ToolApproval } from './tool-approval';
import { ToolApprovalCard } from './tool-approval-card';

const noop = () => {};

afterEach(cleanup);

describe('ToolApproval', () => {
  it('dispatches decisions with tool-specific accessible labels', () => {
    const onApprove = vi.fn();
    const onDecline = vi.fn();
    render(<ToolApproval toolName="write_file" onApprove={onApprove} onDecline={onDecline} />);

    fireEvent.click(screen.getByRole('button', { name: 'Approve write_file' }));
    fireEvent.click(screen.getByRole('button', { name: 'Decline write_file' }));

    expect(onApprove).toHaveBeenCalledOnce();
    expect(onDecline).toHaveBeenCalledOnce();
  });

  it.each(['approved', 'declined'] as const)('announces %s and removes decision controls', status => {
    render(<ToolApproval toolName="write_file" status={status} onApprove={noop} onDecline={noop} />);

    expect(screen.getByRole('status').textContent?.toLowerCase()).toBe(status);
    expect(screen.queryByRole('button', { name: 'Approve write_file' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Decline write_file' })).toBeNull();
  });

  it('blocks decisions while busy and allows a retry once the consumer is idle', () => {
    const onApprove = vi.fn();
    const onDecline = vi.fn();
    const props = { toolName: 'write_file', onApprove, onDecline };
    const { rerender } = render(<ToolApproval {...props} disabled />);

    for (const button of screen.getAllByRole<HTMLButtonElement>('button')) {
      expect(button.disabled).toBe(true);
      fireEvent.click(button);
    }
    expect(onApprove).not.toHaveBeenCalled();
    expect(onDecline).not.toHaveBeenCalled();

    rerender(<ToolApproval {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve write_file' }));
    expect(onApprove).toHaveBeenCalledOnce();
  });

  it('restores decisions when the consumer rolls back a status', () => {
    const props = { toolName: 'write_file', onApprove: vi.fn(), onDecline: vi.fn() };
    const { rerender } = render(<ToolApproval {...props} status="approved" />);

    rerender(<ToolApproval {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Decline write_file' }));
    expect(props.onDecline).toHaveBeenCalledOnce();
    expect(screen.getByRole('status').textContent).toBe('Approval required');
  });

  it('names decisions and outcomes with the consumer labels', () => {
    const labels = { approve: 'Allow', decline: 'Deny', approved: 'Allowed' };
    const { rerender } = render(
      <ToolApproval toolName="write_file" labels={labels} onApprove={noop} onDecline={noop} />,
    );
    expect(screen.getByRole('button', { name: 'Allow write_file' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Deny write_file' })).not.toBeNull();

    rerender(
      <ToolApproval toolName="write_file" labels={labels} status="approved" onApprove={noop} onDecline={noop} />,
    );
    expect(screen.getByRole('status').textContent).toBe('Allowed');
  });

  it('keeps the full arguments available for review', () => {
    const content = `${'A long file body. '.repeat(180)}End of requested change.`;
    render(
      <ToolApproval toolName="write_file" args={{ path: 'src/agent.ts', content }} onApprove={noop} onDecline={noop} />,
    );

    expect(screen.getByText(/End of requested change/).textContent).toContain(content);
  });

  it('allows custom details to replace the argument preview', () => {
    render(
      <ToolApproval toolName="write_file" args={{ path: 'hidden.ts' }} onApprove={noop} onDecline={noop}>
        <p>Custom review details</p>
      </ToolApproval>,
    );

    expect(screen.getByText('Custom review details')).not.toBeNull();
    expect(screen.queryByText(/hidden.ts/)).toBeNull();
  });
});

describe('ToolApprovalCard', () => {
  it('shows what will run and dispatches each decision', () => {
    const onApprove = vi.fn();
    const onDecline = vi.fn();
    render(
      <ToolApprovalCard
        toolName="slack_send_message"
        args={{ channel_id: 'C1', text: 'Deploy finished' }}
        meta="Slack"
        labels={{ approve: 'Allow', decline: 'Deny' }}
        onApprove={onApprove}
        onDecline={onDecline}
      />,
    );

    expect(screen.getByRole('group', { name: 'Tool approval for slack_send_message' })).not.toBeNull();
    expect(screen.getByText('Slack')).not.toBeNull();
    expect(screen.getByText(/Deploy finished/)).not.toBeNull();
    expect(screen.getByRole('status').textContent).toBe('Approval required');
    fireEvent.click(screen.getByRole('button', { name: 'Allow slack_send_message' }));
    fireEvent.click(screen.getByRole('button', { name: 'Deny slack_send_message' }));
    expect(onApprove).toHaveBeenCalledOnce();
    expect(onDecline).toHaveBeenCalledOnce();
  });

  it('offers Always allow only when the consumer handles it', () => {
    const onAlwaysAllow = vi.fn();
    const props = { toolName: 'write_file', onApprove: noop, onDecline: noop };
    const { rerender } = render(<ToolApprovalCard {...props} />);
    expect(screen.queryByRole('button', { name: 'Always allow write_file' })).toBeNull();

    rerender(<ToolApprovalCard {...props} onAlwaysAllow={onAlwaysAllow} />);
    fireEvent.click(screen.getByRole('button', { name: 'Always allow write_file' }));
    expect(onAlwaysAllow).toHaveBeenCalledOnce();
  });

  it('blocks every decision while busy', () => {
    const onAlwaysAllow = vi.fn();
    render(
      <ToolApprovalCard
        toolName="write_file"
        onApprove={noop}
        onDecline={noop}
        onAlwaysAllow={onAlwaysAllow}
        disabled
      />,
    );
    for (const button of screen.getAllByRole<HTMLButtonElement>('button')) expect(button.disabled).toBe(true);
  });
});

describe('ToolApproval in a transcript of inline lines', () => {
  it('stays a row, so the prompt keeps its surface', () => {
    render(
      <ActivityAppearanceProvider value="inline">
        <ToolApproval toolName="write_file" onApprove={vi.fn()} onDecline={vi.fn()} />
      </ActivityAppearanceProvider>,
    );

    expect(screen.getByRole('group', { name: 'Tool approval for write_file' }).getAttribute('data-appearance')).toBe(
      'row',
    );
  });
});
