// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolCallProvider } from '../../../context/tool-call-context';
import type { ToolCallContextValue } from '../../../context/tool-call-context';
import { ToolApprovalBadge } from '../tool-approval-badge';
import type { ToolApprovalRequest } from '../tool-approval-badge';

function approvalTree(request: Partial<ToolApprovalRequest> = {}, overrides: Partial<ToolCallContextValue> = {}) {
  const callbacks = {
    approveToolcall: vi.fn(),
    declineToolcall: vi.fn(),
    approveToolcallGenerate: vi.fn(),
    declineToolcallGenerate: vi.fn(),
    approveNetworkToolcall: vi.fn(),
    declineNetworkToolcall: vi.fn(),
  };
  const approval = {
    toolCallId: 'call-1',
    toolName: 'write_file',
    toolCalled: false,
    toolApprovalMetadata: { toolCallId: 'call-1', toolName: 'write_file', args: {}, runId: 'run-1' },
    isNetwork: false,
    ...request,
  };
  const tree = (
    <ToolCallProvider
      {...callbacks}
      isRunning={false}
      toolCallApprovals={{}}
      networkToolCallApprovals={{}}
      {...overrides}
    >
      <ToolApprovalBadge
        approval={approval}
        title="Write file"
        extraInfo={<button type="button">Show selection reason</button>}
        initialCollapsed
        data-testid="activity"
      >
        <p>Review the requested change</p>
      </ToolApprovalBadge>
    </ToolCallProvider>
  );
  return { tree, callbacks };
}

function renderApproval(request: Partial<ToolApprovalRequest> = {}, overrides: Partial<ToolCallContextValue> = {}) {
  const { tree, callbacks } = approvalTree(request, overrides);
  render(tree);
  return callbacks;
}

function queryDecisionButtons() {
  return screen.queryAllByRole<HTMLButtonElement>('button', { name: /^(Approve|Decline) write_file$/ });
}

afterEach(cleanup);

describe('ToolApprovalBadge', () => {
  describe('when a tool needs approval', () => {
    it.each([
      ['stream', {}, 'approveToolcall', 'declineToolcall', ['call-1']],
      ['generate', { isGenerateMode: true }, 'approveToolcallGenerate', 'declineToolcallGenerate', ['call-1']],
      ['network', { isNetwork: true }, 'approveNetworkToolcall', 'declineNetworkToolcall', ['write_file', 'run-1']],
    ] as const)('routes both decisions through the %s callbacks', (_mode, request, approve, decline, expected) => {
      const callbacks = renderApproval(request);

      fireEvent.click(screen.getByRole('button', { name: 'Approve write_file' }));
      fireEvent.click(screen.getByRole('button', { name: 'Decline write_file' }));

      expect(callbacks[approve]).toHaveBeenCalledExactlyOnceWith(...expected);
      expect(callbacks[decline]).toHaveBeenCalledExactlyOnceWith(...expected);
      for (const [name, callback] of Object.entries(callbacks)) {
        if (name !== approve && name !== decline) expect(callback).not.toHaveBeenCalled();
      }
    });

    it('keeps the request expanded so the decision controls cannot be hidden', () => {
      renderApproval();

      expect(screen.getByText('Review the requested change')).not.toBeNull();
      expect(screen.getByRole('status').textContent).toBe('Approval required');
      expect(screen.queryByRole('button', { expanded: true })).toBeNull();
      expect(screen.queryByRole('button', { expanded: false })).toBeNull();
    });

    it('prevents another decision while a run is in flight', () => {
      const callbacks = renderApproval({}, { isRunning: true });

      const buttons = queryDecisionButtons();
      expect(buttons).toHaveLength(2);
      for (const button of buttons) {
        expect(button.disabled).toBe(true);
        fireEvent.click(button);
      }
      expect(callbacks.approveToolcall).not.toHaveBeenCalled();
      expect(callbacks.declineToolcall).not.toHaveBeenCalled();
    });
  });

  describe('with host approval options', () => {
    function host(alwaysAllow: (toolName: string) => Promise<void> = vi.fn(async () => {})) {
      return {
        variant: 'card' as const,
        labels: { approve: 'Allow', decline: 'Deny', approved: 'Allowed' },
        describe: () => 'Files',
        alwaysAllow: { canAlwaysAllow: (toolName: string) => toolName === 'write_file', alwaysAllow },
      };
    }

    it('shows a waiting call as the host card, then the outcome in its words', () => {
      const { tree } = approvalTree({}, { approvalOptions: host() });
      const { rerender } = render(tree);
      expect(screen.getByRole('group', { name: 'Tool approval for write_file' })).not.toBeNull();
      expect(screen.getByText('Files')).not.toBeNull();
      expect(screen.getByText('Review the requested change')).not.toBeNull();
      expect(screen.getByRole('button', { name: 'Allow write_file' })).not.toBeNull();
      expect(screen.getByRole('button', { name: 'Deny write_file' })).not.toBeNull();

      rerender(
        approvalTree({}, { approvalOptions: host(), toolCallApprovals: { 'call-1': { status: 'approved' } } }).tree,
      );
      expect(screen.queryByRole('group', { name: 'Tool approval for write_file' })).toBeNull();
      expect(screen.getByRole('status').textContent).toBe('Allowed');
    });

    it('keeps the inline prompt for a host that does not choose the card', () => {
      renderApproval({}, { approvalOptions: { labels: { approve: 'Allow' } } });
      expect(screen.queryByRole('group', { name: 'Tool approval for write_file' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Allow write_file' })).not.toBeNull();
    });

    it('keeps the tool allowed, then approves this call once', async () => {
      const options = host();
      const callbacks = renderApproval({}, { approvalOptions: options });

      fireEvent.click(screen.getByRole('button', { name: 'Always allow write_file' }));

      await waitFor(() => expect(callbacks.approveToolcall).toHaveBeenCalledExactlyOnceWith('call-1'));
      expect(options.alwaysAllow.alwaysAllow).toHaveBeenCalledExactlyOnceWith('write_file');
      expect(callbacks.declineToolcall).not.toHaveBeenCalled();
    });

    it('blocks every decision while the host saves', async () => {
      let finish = () => {};
      const options = host(vi.fn(() => new Promise<void>(resolve => (finish = resolve))));
      const callbacks = renderApproval({}, { approvalOptions: options });

      fireEvent.click(screen.getByRole('button', { name: 'Always allow write_file' }));
      for (const button of screen.getAllByRole<HTMLButtonElement>('button', { name: /write_file$/ })) {
        expect(button.disabled).toBe(true);
        fireEvent.click(button);
      }
      expect(options.alwaysAllow.alwaysAllow).toHaveBeenCalledOnce();

      finish();
      await waitFor(() => expect(callbacks.approveToolcall).toHaveBeenCalledOnce());
    });

    it('leaves the call pending when the save fails', async () => {
      const options = host(vi.fn(async () => Promise.reject(new Error('Forbidden'))));
      const callbacks = renderApproval({}, { approvalOptions: options });

      fireEvent.click(screen.getByRole('button', { name: 'Always allow write_file' }));

      await waitFor(() =>
        expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Allow write_file' }).disabled).toBe(false),
      );
      expect(callbacks.approveToolcall).not.toHaveBeenCalled();
    });

    it('stays busy until the approval settles, and keeps the call pending when it fails', async () => {
      let fail = (_error: Error) => {};
      const approveToolcall = vi.fn(() => new Promise<void>((_resolve, reject) => (fail = reject)));
      const options = host();
      renderApproval({}, { approvalOptions: options, approveToolcall });

      fireEvent.click(screen.getByRole('button', { name: 'Always allow write_file' }));
      await waitFor(() => expect(approveToolcall).toHaveBeenCalledExactlyOnceWith('call-1'));
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Allow write_file' }).disabled).toBe(true);

      fail(new Error('Network error'));
      await waitFor(() =>
        expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Allow write_file' }).disabled).toBe(false),
      );
      expect(options.alwaysAllow.alwaysAllow).toHaveBeenCalledOnce();
    });

    it('checks and saves the nested tool a Code Mode program waits on, approving the program call', async () => {
      const options = host();
      const callbacks = renderApproval(
        {
          toolName: 'execute',
          toolApprovalMetadata: { toolCallId: 'call-1', toolName: 'write_file', args: {}, runId: 'run-1' },
        },
        { approvalOptions: options },
      );

      fireEvent.click(screen.getByRole('button', { name: 'Always allow write_file' }));

      await waitFor(() => expect(callbacks.approveToolcall).toHaveBeenCalledExactlyOnceWith('call-1'));
      expect(options.alwaysAllow.alwaysAllow).toHaveBeenCalledExactlyOnceWith('write_file');
    });

    it('keeps the tool row’s extra controls on the card', () => {
      renderApproval({}, { approvalOptions: host() });
      expect(screen.getByRole('button', { name: 'Show selection reason' })).not.toBeNull();
    });

    it('offers Always allow on the inline prompt too', async () => {
      const options = { ...host(), variant: undefined };
      const callbacks = renderApproval({}, { approvalOptions: options });
      expect(screen.queryByRole('group', { name: 'Tool approval for write_file' })).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Always allow write_file' }));

      await waitFor(() => expect(callbacks.approveToolcall).toHaveBeenCalledExactlyOnceWith('call-1'));
      expect(options.alwaysAllow.alwaysAllow).toHaveBeenCalledExactlyOnceWith('write_file');
    });

    it.each([
      [
        'a tool the host does not accept',
        {
          toolName: 'read_file',
          toolApprovalMetadata: { toolCallId: 'call-1', toolName: 'read_file', args: {}, runId: 'run-1' },
        },
      ],
      ['a generate call', { isGenerateMode: true }],
      ['a network call', { isNetwork: true }],
    ] as const)('offers only two choices for %s', (_case, request) => {
      renderApproval(request, { approvalOptions: host() });

      expect(screen.queryByRole('button', { name: /^Always allow/ })).toBeNull();
    });
  });

  describe('once decided', () => {
    it.each(['approved', 'declined'] as const)('keeps %s in the header when the details collapse', status => {
      renderApproval({}, { toolCallApprovals: { 'call-1': { status } } });

      expect(queryDecisionButtons()).toHaveLength(0);
      const trigger = screen.getByRole('button', { expanded: false });
      fireEvent.click(trigger);
      expect(screen.getByRole('button', { expanded: true })).toBe(trigger);
      fireEvent.click(trigger);
      expect(screen.getByRole('status').textContent?.toLowerCase()).toBe(status);
    });

    it('keeps the status after the tool has run', () => {
      renderApproval({ toolCalled: true }, { toolCallApprovals: { 'call-1': { status: 'approved' } } });

      expect(screen.getByRole('status').textContent).toBe('Approved');
      expect(queryDecisionButtons()).toHaveLength(0);
    });
  });

  describe('when a network repeats the same tool in different runs', () => {
    it('keeps the new run actionable despite the older decision', () => {
      const callbacks = renderApproval(
        { isNetwork: true },
        { networkToolCallApprovals: { 'run-0-write_file': { status: 'declined' } } },
      );

      fireEvent.click(screen.getByRole('button', { name: 'Approve write_file' }));

      expect(callbacks.approveNetworkToolcall).toHaveBeenCalledExactlyOnceWith('write_file', 'run-1');
    });

    it('shows the decision belonging to this run', () => {
      renderApproval({ isNetwork: true }, { networkToolCallApprovals: { 'run-1-write_file': { status: 'approved' } } });

      expect(queryDecisionButtons()).toHaveLength(0);
      expect(screen.getByRole('status').textContent).toBe('Approved');
    });

    it('preserves tool-name approval keys for metadata without a run ID', () => {
      renderApproval(
        { isNetwork: true, toolApprovalMetadata: { toolCallId: 'call-1', toolName: 'write_file', args: {} } },
        { networkToolCallApprovals: { write_file: { status: 'declined' } } },
      );

      expect(queryDecisionButtons()).toHaveLength(0);
      expect(screen.getByRole('status').textContent).toBe('Declined');
    });
  });

  describe('when approval is no longer needed', () => {
    it('hides the request once the tool ran without a recorded decision', () => {
      renderApproval({ toolCalled: true });

      expect(queryDecisionButtons()).toHaveLength(0);
      expect(screen.queryByRole('status')).toBeNull();
    });

    it('renders ordinary tools without an approval provider', () => {
      render(
        <ToolApprovalBadge
          title="Read file"
          approval={{
            toolCallId: 'call-1',
            toolName: 'read_file',
            toolCalled: true,
            toolApprovalMetadata: undefined,
            isNetwork: false,
          }}
        />,
      );

      expect(screen.getByText('Read file')).not.toBeNull();
      expect(screen.queryByRole('button')).toBeNull();
      expect(screen.queryByRole('status')).toBeNull();
    });
  });
});

describe('ToolApprovalBadge across a live stream', () => {
  it('keeps the same activity and the decision while approval metadata arrives and clears', () => {
    const { rerender } = render(approvalTree({ toolApprovalMetadata: undefined }).tree);
    const activity = screen.getByTestId('activity');

    rerender(approvalTree().tree);
    expect(screen.getByTestId('activity')).toBe(activity);
    expect(screen.getByRole('status').textContent).toBe('Approval required');

    rerender(
      approvalTree(
        { toolApprovalMetadata: undefined, toolCalled: true },
        { toolCallApprovals: { 'call-1': { status: 'approved' } } },
      ).tree,
    );
    expect(screen.getByTestId('activity')).toBe(activity);
    expect(screen.getByRole('status').textContent).toBe('Approved');
  });
});
