// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolBadge } from '../tool-badge';
import { ToolResumeAnswer } from '../tool-resume-answer';
import { ToolCallProvider } from '@/domains/chat/context/tool-call-context';
import { TooltipProvider } from '@/ds/components/Tooltip';

const renderWithProviders = (node: ReactNode) =>
  render(
    <TooltipProvider>
      <ToolCallProvider
        approveToolcall={vi.fn()}
        declineToolcall={vi.fn()}
        approveToolcallGenerate={vi.fn()}
        declineToolcallGenerate={vi.fn()}
        approveNetworkToolcall={vi.fn()}
        declineNetworkToolcall={vi.fn()}
        isRunning={false}
        toolCallApprovals={{}}
        networkToolCallApprovals={{}}
      >
        {node}
      </ToolCallProvider>
    </TooltipProvider>,
  );

afterEach(() => cleanup());

describe('ToolBadge', () => {
  describe('when the call is suspended with a resume schema', () => {
    const sizeSchema = { type: 'object', properties: { size: { type: 'string' } }, required: ['size'] };
    const suspended = (props: { suspendPayload?: unknown; resumeSchema?: unknown }) => (
      <ToolBadge
        toolName="pickSize"
        args={{}}
        result={undefined}
        toolOutput={[]}
        toolCallId="call-1"
        toolApprovalMetadata={undefined}
        isNetwork={false}
        resumeAnswer={schema => <ToolResumeAnswer schema={schema} onResume={vi.fn(async () => {})} />}
        {...props}
      />
    );

    it('asks through the form even when the tool suspended without a payload', () => {
      renderWithProviders(suspended({ resumeSchema: JSON.stringify(sizeSchema) }));

      expect(screen.getByRole('textbox', { name: /size/i })).toBeTruthy();
      expect(screen.queryByTestId('tool-resume-payload')).toBeNull();
    });

    it("prefers the payload's schema over the record's, and leaves the schema out of the question", () => {
      const teamSchema = { type: 'object', properties: { team: { type: 'string' } } };
      renderWithProviders(
        suspended({
          suspendPayload: { question: 'Which team?', resumeSchema: teamSchema },
          resumeSchema: JSON.stringify(sizeSchema),
        }),
      );

      expect(screen.getByRole('textbox', { name: /team/i })).toBeTruthy();
      expect(screen.queryByRole('textbox', { name: /size/i })).toBeNull();
      expect(screen.getByTestId('tool-resume-payload').textContent).not.toContain('properties');
    });

    it('shows only the form when the payload carried nothing but its schema', () => {
      renderWithProviders(suspended({ suspendPayload: { resumeSchema: sizeSchema } }));

      expect(screen.getByRole('textbox', { name: /size/i })).toBeTruthy();
      expect(screen.queryByTestId('tool-resume-payload')).toBeNull();
    });
  });

  it('offers nothing to open for a call whose only arguments are internal metadata', () => {
    renderWithProviders(
      <ToolBadge
        toolName="listAgents"
        args={{ __mastraMetadata: { source: 'internal' } }}
        result={undefined}
        toolOutput={[]}
        toolCallId="call-1"
        toolApprovalMetadata={undefined}
        isNetwork={false}
      />,
    );

    expect(screen.getByText('ListAgents')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('renders tool arguments as a static code block', () => {
    renderWithProviders(
      <ToolBadge
        toolName="searchDocs"
        args={{
          query: 'CodeBlock',
          __mastraMetadata: { source: 'internal' },
          _background: true,
        }}
        result={undefined}
        toolOutput={[]}
        toolCallId="call-1"
        toolApprovalMetadata={undefined}
        isNetwork={false}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /SearchDocs/ }));

    const toolArgs = screen.getByTestId('tool-args');

    expect(toolArgs.textContent).toContain('"query": "CodeBlock"');
    expect(toolArgs.textContent).not.toContain('__mastraMetadata');
    expect(toolArgs.textContent).not.toContain('_background');
    expect(screen.queryByLabelText('Code editor')).toBeNull();
  });

  it("shows a command's description alone on its row, and the command without one", () => {
    const command = "cd packages/core && rg -n 'processor' src | head -20";
    const badge = (args: Record<string, unknown>) => (
      <ToolBadge
        toolName="execute_command"
        args={args}
        result={undefined}
        toolOutput={[]}
        toolCallId="call-1"
        toolApprovalMetadata={undefined}
        isNetwork={false}
      />
    );

    const { unmount } = renderWithProviders(badge({ description: 'Finding the processor wiring', command }));
    expect(screen.getByText('Finding the processor wiring')).toBeTruthy();
    expect(screen.queryByText('Run')).toBeNull();
    unmount();

    renderWithProviders(badge({ command }));
    expect(screen.getByText('Run')).toBeTruthy();
    expect(screen.getByText("rg -n 'processor' src | head -20")).toBeTruthy();
  });

  it('renders tool results as a static code block', () => {
    renderWithProviders(
      <ToolBadge
        toolName="getWeather"
        args={{ location: 'Paris' }}
        result={{
          temperature: 20,
          conditions: 'cloudy',
        }}
        toolOutput={[]}
        toolCallId="call-1"
        toolApprovalMetadata={undefined}
        isNetwork={false}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /GetWeather/ }));

    const toolResult = screen.getByTestId('tool-result');

    expect(toolResult.textContent).toContain('"temperature": 20');
    expect(toolResult.textContent).toContain('"conditions": "cloudy"');
    expect(screen.queryByLabelText('Code editor')).toBeNull();
  });

  it('renders a result of false, since a falsy value is still an answer', () => {
    renderWithProviders(
      <ToolBadge
        toolName="checkAccess"
        args={{ user: 'ada' }}
        result={false}
        toolOutput={[]}
        toolCallId="call-1"
        toolApprovalMetadata={undefined}
        isNetwork={false}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /CheckAccess/ }));

    expect(screen.getByTestId('tool-result').textContent).toBe('false');
  });
});

describe('ToolBadge edit body', () => {
  describe('when a successful edit returns a long result', () => {
    it('keeps the full result copyable alongside the file change', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.assign(navigator, { clipboard: { writeText } });
      const result = 'Updated successfully.\n'.repeat(100);
      renderWithProviders(
        <ToolBadge
          toolName="mastra_workspace_edit_file"
          args={{ path: 'a.ts', old_string: 'x', new_string: 'y' }}
          result={result}
          toolOutput={[]}
          toolCallId="call-edit"
          toolApprovalMetadata={undefined}
          isNetwork={false}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /Edit/ }));

      expect(screen.getByRole('group', { name: 'File change' })).toBeTruthy();
      expect(screen.getByTestId('tool-result').textContent).toBe(result);
      fireEvent.click(screen.getByRole('button', { name: 'Copy to clipboard' }));
      await screen.findByRole('button', { name: 'Copied!' });
      expect(writeText).toHaveBeenCalledExactlyOnceWith(result);
    });
  });

  describe('when a shell command includes additional arguments', () => {
    it('keeps every argument available for inspection and copying', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.assign(navigator, { clipboard: { writeText } });
      const args = { command: 'pnpm test', cwd: '/workspace', timeout: 30000 };
      renderWithProviders(
        <ToolBadge
          toolName="execute_command"
          args={args}
          result={undefined}
          toolOutput={[]}
          toolCallId="call-command"
          toolApprovalMetadata={undefined}
          isNetwork={false}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /Run/ }));

      expect(screen.getByTestId('tool-args').textContent).toContain('"cwd": "/workspace"');
      expect(screen.getByTestId('tool-args').textContent).toContain('"timeout": 30000');
      fireEvent.click(screen.getByRole('button', { name: 'Copy to clipboard' }));
      await screen.findByRole('button', { name: 'Copied!' });
      expect(writeText).toHaveBeenCalledExactlyOnceWith(JSON.stringify(args, null, 2));
    });
  });

  it('shows an edit-style call as a diff instead of raw arguments', () => {
    renderWithProviders(
      <ToolBadge
        toolName="mastra_workspace_edit_file"
        args={{ path: 'a.ts', old_string: 'x', new_string: 'y' }}
        result={undefined}
        toolOutput={[]}
        toolCallId="call-3"
        toolApprovalMetadata={undefined}
        isNetwork={false}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Edit/ }));

    expect(screen.getByRole('group', { name: 'File change' })).toBeTruthy();
    expect(screen.queryByTestId('tool-args')).toBeNull();
  });
});
