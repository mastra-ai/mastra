// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolCallProvider } from '../../../context/tool-call-context';
import type { CodeModeProgressEvent } from '../../code-mode';
import { CodeModeBadge } from '../code-mode-badge';

// jsdom does not implement Range.prototype.getClientRects, which CodeMirror's
// measure cycle calls asynchronously after mount.
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => {
    const rects = [] as unknown as DOMRectList;
    (rects as unknown as { item: (index: number) => DOMRect | null }).item = () => null;
    return rects;
  };
  Range.prototype.getBoundingClientRect = () => new DOMRect();
}

const renderWithProvider = (node: ReactNode) => render(withProvider(node));

const withProvider = (
  node: ReactNode,
  toolCallApprovals: { [id: string]: { status: 'approved' | 'declined' } } = {},
) => (
  <ToolCallProvider
    approveToolcall={vi.fn()}
    declineToolcall={vi.fn()}
    approveToolcallGenerate={vi.fn()}
    declineToolcallGenerate={vi.fn()}
    approveNetworkToolcall={vi.fn()}
    declineNetworkToolcall={vi.fn()}
    isRunning={false}
    toolCallApprovals={toolCallApprovals}
    networkToolCallApprovals={{}}
  >
    {node}
  </ToolCallProvider>
);

const runningCall = (index: number): CodeModeProgressEvent => ({
  type: 'data-code-mode-call',
  data: { key: `k${index}`, tool: `tool_${index}`, status: 'running', startedAt: 1_000 },
  transient: true,
});

afterEach(() => cleanup());

describe('CodeModeBadge', () => {
  it('renders the program, result, and logs when expanded', () => {
    renderWithProvider(
      <CodeModeBadge
        toolName="execute_typescript"
        code="const x = await external_getOrders({ limit: 5 });\nreturn x;"
        result={{ success: true, result: { count: 5 }, logs: ['fetched 5 orders'] }}
        toolCallId="call-1"
        toolApprovalMetadata={undefined}
        isNetwork={false}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /execute_typescript/ }));

    expect(screen.getByTestId('code-mode-program').textContent).toContain('external_getOrders');
    expect(screen.getByTestId('code-mode-result')).toBeTruthy();
    expect(screen.getByTestId('code-mode-logs').textContent).toContain('fetched 5 orders');
    expect(screen.queryByTestId('code-mode-error')).toBeNull();
  });

  it('pretty-prints a single-line program into multiple lines', async () => {
    renderWithProvider(
      <CodeModeBadge
        toolName="execute_typescript"
        code="const a = await external_one({}); const b = await external_two({}); return a + b;"
        result={{ success: true, result: 3 }}
        toolCallId="call-fmt"
        toolApprovalMetadata={undefined}
        isNetwork={false}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /execute_typescript/ }));

    // The raw program is a single line (no newlines). Formatting is async
    // (prettier loads lazily), so wait for the reflowed, multi-line source.
    await waitFor(() => {
      const text = screen.getByTestId('code-mode-program').textContent ?? '';
      expect(text).toContain('external_one');
      expect(text).toContain('external_two');
      // prettier splits the three statements onto separate lines.
      expect(text.split('\n').length).toBeGreaterThan(1);
    });
  });

  it('renders an error with its line number', () => {
    renderWithProvider(
      <CodeModeBadge
        toolName="sales_code"
        code="throw new Error('boom');"
        result={{ success: false, error: { message: 'boom', name: 'Error', line: 1 } }}
        toolCallId="call-2"
        toolApprovalMetadata={undefined}
        isNetwork={false}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /sales_code/ }));

    const error = screen.getByTestId('code-mode-error');
    expect(error.textContent).toContain('Error: boom');
    expect(error.textContent).toContain('line 1');
    expect(screen.queryByTestId('code-mode-result')).toBeNull();
    expect(screen.queryByTestId('code-mode-logs')).toBeNull();
  });

  it('draws no call rows for a result without toolCalls', () => {
    renderWithProvider(
      <CodeModeBadge
        toolName="execute_typescript"
        code="return 1;"
        result={{ success: true, result: 1 }}
        toolCallId="call-3"
        toolApprovalMetadata={undefined}
        isNetwork={false}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /execute_typescript/ }));

    expect(screen.queryByTestId('code-mode-calls')).toBeNull();
  });

  it('draws a call without a duration and says how many calls the result left out', () => {
    renderWithProvider(
      <CodeModeBadge
        toolName="execute"
        code="return 1;"
        result={{
          success: true,
          result: 1,
          toolCalls: [{ key: 'k1', tool: 'linear.get_issue', status: 'success', input: { id: 'COR-1' } }],
          toolCallsOmitted: 2,
        }}
        toolCallId="call-5"
        toolApprovalMetadata={undefined}
        isNetwork={false}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /execute/ }));

    const row = screen.getByTestId('code-mode-call');
    expect(row.textContent).toContain('linear.get_issue');
    expect(row.textContent).not.toMatch(/\d+(ms|s)\b/);
    expect(screen.getByTestId('code-mode-calls-omitted').textContent).toBe('2 more calls not recorded');
    expect(screen.getByText('3 calls')).toBeTruthy();
  });

  it('asks for approval when a nested call suspends the running program for it', () => {
    renderWithProvider(
      <CodeModeBadge
        toolName="execute"
        code='await tools["linear.save_issue"]({ title: "x" });'
        progress={[
          {
            type: 'data-code-mode-call',
            data: { key: 'k1', tool: 'linear.save_issue', status: 'suspended', durationMs: 3 },
            transient: true,
          },
        ]}
        toolCallId="call-4"
        toolApprovalMetadata={{ toolCallId: 'call-4', toolName: 'linear.save_issue', args: { title: 'x' } }}
        isNetwork={false}
      />,
    );

    expect(screen.getByRole('button', { name: /approve/i })).toBeTruthy();
    expect(screen.getByTestId('code-mode-call').getAttribute('data-call-status')).toBe('suspended');
  });

  it('stays open once the nested call is approved and the approval record goes away', () => {
    const props = {
      toolName: 'execute',
      code: 'await tools["linear.save_issue"]({ title: "x" });',
      progress: [runningCall(1)],
      toolCallId: 'call-6',
      isNetwork: false,
    };
    const { rerender } = render(
      withProvider(
        <CodeModeBadge
          {...props}
          toolApprovalMetadata={{ toolCallId: 'call-6', toolName: 'tool_1', args: { title: 'x' } }}
        />,
      ),
    );
    expect(screen.getByTestId('code-mode-program')).toBeTruthy();

    rerender(
      withProvider(<CodeModeBadge {...props} toolApprovalMetadata={undefined} />, { 'call-6': { status: 'approved' } }),
    );

    expect(screen.getByTestId('code-mode-program')).toBeTruthy();
    expect(screen.getByTestId('code-mode-calls')).toBeTruthy();
  });

  it('says it waits for input instead of announcing a suspended call as running', () => {
    const props = {
      toolName: 'execute',
      code: 'return 1;',
      status: 'running' as const,
      toolCallId: 'call-7',
      toolApprovalMetadata: undefined,
      isNetwork: false,
    };
    const { rerender } = render(withProvider(<CodeModeBadge {...props} />));
    // The live region is there before it has anything to say, so the change is announced.
    const region = screen.getByRole('status');
    expect(region.textContent).toBe('');

    rerender(
      withProvider(
        <CodeModeBadge
          {...props}
          suspendPayload={{
            type: 'code-mode-suspended',
            checkpoint: 'c',
            call: { key: 'k1', tool: 'ask_user' },
            suspendPayload: { question: 'Which size?' },
          }}
        />,
      ),
    );

    const card = screen.getByTestId('code-mode-badge');
    expect(screen.getByRole('status')).toBe(region);
    expect(region.textContent).toBe('Waiting for input');
    // The question shows in the card, read-only without a way to answer.
    expect(screen.getByTestId('tool-resume-payload').textContent).toContain('Which size?');
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
    expect(card.getAttribute('aria-busy')).toBe('false');
    expect(card.textContent).not.toContain('Running');
  });

  it('folds the middle of a long call list behind a control, but never a call still running', () => {
    const finished = (index: number): CodeModeProgressEvent => ({
      type: 'data-code-mode-call',
      data: { key: `k${index}`, tool: `tool_${index}`, status: 'success', durationMs: 1 },
      transient: true,
    });
    const progress = Array.from({ length: 120 }, (_, index) => (index === 60 ? runningCall(index) : finished(index)));
    renderWithProvider(
      <CodeModeBadge
        toolName="execute"
        code="return 1;"
        progress={progress}
        toolCallId="call-8"
        toolApprovalMetadata={undefined}
        isNetwork={false}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /execute/ }));

    expect(screen.getAllByTestId('code-mode-call')).toHaveLength(51);
    expect(screen.getByText('tool_0')).toBeTruthy();
    expect(screen.getByText('tool_119')).toBeTruthy();
    expect(screen.getByText('tool_60')).toBeTruthy();
    expect(screen.queryByText('tool_50')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Show 50 more calls' }));

    expect(screen.getAllByTestId('code-mode-call')).toHaveLength(120);
    expect(screen.getByText('tool_50')).toBeTruthy();
  });
});
