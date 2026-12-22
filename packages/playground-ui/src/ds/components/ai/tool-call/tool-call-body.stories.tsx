import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';
import { Activity, ActivityContent, ActivityHeadline, ActivityTrigger } from '../activity';
import { ToolCallArguments } from './tool-call-arguments';
import { ToolCallBody } from './tool-call-body';
import type { ToolCallBodyProps } from './tool-call-body';
import { ToolCallEdit } from './tool-call-edit';
import { ToolCallExitStatus } from './tool-call-exit-status';
import { ToolCallCommand, ToolCallMono } from './tool-call-mono';
import { ToolCallOutput } from './tool-call-output';
import { presentTool } from './tool-presentation';

/** The line Factory's `ToolCard` and Studio's sandbox badge draw around the body, with how the process ended beside it. */
function ToolCallLine(props: ToolCallBodyProps) {
  const { toolName, args, status, exit } = props;
  const { icon: ToolIcon, label, detail, description } = presentTool(toolName, args);
  return (
    <Activity status={status} defaultOpen aria-label={`Tool: ${toolName}`}>
      <div className="flex w-full min-w-0 items-center">
        <ActivityTrigger className="min-w-0 flex-1">
          <ActivityHeadline icon={<ToolIcon aria-hidden />} label={label} detail={detail} description={description} />
        </ActivityTrigger>
        {exit && <ToolCallExitStatus exit={exit} />}
      </div>
      <ActivityContent>
        <ToolCallBody {...props} />
      </ActivityContent>
    </Activity>
  );
}

const command = 'pnpm test ledger';

const meta = {
  title: 'AI/Tools/Call Body',
  component: ToolCallBody,
  subcomponents: {
    ToolCallArguments,
    ToolCallCommand,
    ToolCallEdit,
    ToolCallExitStatus,
    ToolCallMono,
    ToolCallOutput,
  },
  render: args => <ToolCallLine {...args} />,
  args: { toolName: 'execute_command', args: { command }, command, status: 'idle' },
  argTypes: {
    command: { description: 'The shell command the call ran; it replaces the JSON arguments.' },
    output: { description: 'What the call printed while it ran.' },
    exit: { description: 'How the process ended, when it reported its exit.' },
    showFullArguments: { description: 'Shows a whole edit, for a call waiting on approval.', control: 'boolean' },
  },
  decorators: [
    Story => (
      <div className="w-full max-w-3xl p-4">
        <Story />
      </div>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          'What an expanded tool call shows, the same in Studio, Factory and Code Mode rows. Apps pass the call as a `ToolCallView`; the body picks the block for it: a command with its output, a file change, or arguments and a result.',
      },
    },
  },
} satisfies Meta<typeof ToolCallBody>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Output streams in under the command, and its box stays on the latest line. */
export const RunningCommand: Story = {
  args: {
    status: 'running',
    output: Array.from({ length: 40 }, (_, index) => ` ✓ ledger/export.test.ts > row ${index + 1}`).join('\n'),
  },
  play: async ({ canvasElement }) => {
    const output = within(canvasElement).getByText(/row 40$/);
    await expect(output.scrollHeight).toBeGreaterThan(output.clientHeight);
    // The box is reversed, so its resting scroll position is its end.
    await expect(output.scrollTop).toBe(0);
    await expect(output).toHaveStyle({ flexDirection: 'column-reverse' });
  },
};

/** Copying a command takes it without the `$` in the margin. */
export const SucceededCommand: Story = {
  args: { output: ' ✓ ledger/export.test.ts (12 tests)\n\n Tests  12 passed (12)', exit: { exitCode: 0 } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByText('exit 0')).not.toBeInTheDocument();
    const [copyCommand] = canvas.getAllByRole('button', { name: 'Copy to clipboard' });
    if (!copyCommand) throw new Error('Expected a copy button on the command');
    await userEvent.setup().click(copyCommand);
    await expect(await navigator.clipboard.readText()).toBe(command);
  },
};

/** The output keeps what the command printed and ends with its exit code. */
export const FailedCommand: Story = {
  args: {
    status: 'error',
    output: ' ✗ ledger/export.test.ts > quotes commas\n   expected "a,b" to be "\\"a,b\\""\n',
    result: 'Tests failed',
    exit: { exitCode: 1 },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('exit 1')).toBeVisible();
    await expect(canvas.getByText(/quotes commas[\s\S]*Exit code: 1$/)).toBeVisible();
  },
};

/** The process never started, so its exit code is a placeholder and the reason stands in for it. */
export const CommandCouldNotRun: Story = {
  args: {
    status: 'error',
    output: 'Starting sandbox…\n',
    exit: { exitCode: -1, error: 'Sandbox ran out of disk space' },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('error')).toBeVisible();
    await expect(canvas.getByText(/Error: Sandbox ran out of disk space/)).toBeVisible();
  },
};

/** Every way a process can end badly. One stopped on purpose warns; a clean exit shows nothing. */
export const ExitStatuses: Story = {
  render: () => (
    <div className="flex items-center gap-2">
      <ToolCallExitStatus exit={{ exitCode: 127 }} />
      <ToolCallExitStatus exit={{ exitCode: 137, killed: true }} />
      <ToolCallExitStatus exit={{ exitCode: 124, timedOut: true }} />
      <ToolCallExitStatus exit={{ exitCode: -1, error: 'Sandbox unavailable' }} />
      <ToolCallExitStatus exit={{ exitCode: 0 }} />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    for (const status of ['exit 127', 'killed', 'timed out', 'error']) {
      await expect(canvas.getByText(status)).toBeVisible();
    }
    await expect(canvas.queryByText('exit 0')).not.toBeInTheDocument();
  },
};

/** Removed lines, then added lines, highlighted for the file's language. The result stays under the change. */
export const EditedFile: Story = {
  args: {
    toolName: 'string_replace_lsp',
    args: {
      path: 'src/ledger/export.ts',
      old_string: "return rows.map(row => row.join(','));",
      new_string: "const quoted = rows.map(row => row.map(quote));\nreturn quoted.map(row => row.join(','));",
    },
    command: undefined,
    result: 'Replaced 1 occurrence in src/ledger/export.ts',
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const change = canvas.getByRole('group', { name: 'File change' });
    await expect(change.textContent).toBe(
      "-return rows.map(row => row.join(','));+const quoted = rows.map(row => row.map(quote));+return quoted.map(row => row.join(','));",
    );
    await expect(canvas.getByTestId('tool-result')).toHaveTextContent('Replaced 1 occurrence');
  },
};

/** A new file shows as its content rather than a diff. */
export const WrittenFile: Story = {
  args: {
    toolName: 'write_file',
    args: {
      path: 'src/ledger/quote.ts',
      content: 'export function quote(cell: string) {\n  return `"${cell.replaceAll(\'"\', \'""\')}"`;\n}\n',
    },
    command: undefined,
    result: 'Wrote 3 lines to src/ledger/quote.ts',
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('figure')).toHaveTextContent('src/ledger/quote.ts');
    await expect(canvas.queryByRole('group', { name: 'File change' })).not.toBeInTheDocument();
  },
};

const longEdit = {
  path: 'src/ledger/accounts.ts',
  old_string: 'export const accounts = [];',
  new_string: Array.from({ length: 220 }, (_, index) => `export const account${index + 1} = ${index + 1};`).join('\n'),
};

/** A long change is cut at 200 lines a side. */
export const LongEdit: Story = {
  args: { toolName: 'string_replace_lsp', args: longEdit, command: undefined },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText('… 20 more lines')).toBeInTheDocument();
  },
};

/** Waiting on approval, the same change shows every line, in a box that scrolls. */
export const LongEditAwaitingApproval: Story = {
  args: { toolName: 'string_replace_lsp', args: longEdit, command: undefined, showFullArguments: true },
  play: async ({ canvasElement }) => {
    const change = within(canvasElement).getByRole('group', { name: 'File change' });
    await expect(within(canvasElement).queryByText(/more lines/)).not.toBeInTheDocument();
    await expect(change).toHaveTextContent('export const account220 = 220;');
    await expect(change.scrollHeight).toBeGreaterThan(change.clientHeight);
  },
};

/** Any other tool: its arguments as JSON, then what it returned. */
export const ArgumentsAndResult: Story = {
  args: {
    toolName: 'lookup_invoice',
    args: { invoiceId: 'INV-2041' },
    command: undefined,
    result: { status: 'paid', total: 1290 },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByTestId('tool-args')).toHaveTextContent('"invoiceId": "INV-2041"');
    await expect(canvas.getByTestId('tool-result')).toHaveTextContent('"status": "paid"');
  },
};

/** A failed call's result reads as an error. */
export const FailedCall: Story = {
  args: {
    toolName: 'lookup_invoice',
    args: { invoiceId: 'INV-9999' },
    command: undefined,
    status: 'error',
    result: 'Invoice INV-9999 was not found.',
  },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByTestId('tool-result')).toHaveTextContent('Invoice INV-9999 was not found.');
  },
};
