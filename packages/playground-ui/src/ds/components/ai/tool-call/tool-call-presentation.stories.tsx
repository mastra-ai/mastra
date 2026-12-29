import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';
import { Activity, ActivityContent, ActivityHeadline, ActivityTrigger } from '../activity';
import { ToolCallArguments } from './tool-call-arguments';
import { ToolCallGroup } from './tool-call-group';
import type { ToolCallGroupStep } from './tool-call-group';
import { ToolCallCommand } from './tool-call-mono';
import { ToolCallOutput } from './tool-call-output';
import { hasToolArguments, presentTool } from './tool-presentation';

interface ToolBlocksExampleProps extends ToolCallGroupStep {
  argsText?: string;
  hideArguments?: boolean;
  commandOnly?: boolean;
  output?: string;
  defaultOpen?: boolean;
}

function ToolBlocksExample({
  toolName,
  args,
  argsText,
  hideArguments,
  commandOnly,
  status,
  output,
  defaultOpen,
}: ToolBlocksExampleProps) {
  const { icon: ToolIcon, label, detail, command } = presentTool(toolName, args);
  const showsCommand = Boolean(commandOnly && command);
  const hasBody = showsCommand || output !== undefined || hasToolArguments({ toolName, args, argsText, hideArguments });
  return (
    <Activity status={status} defaultOpen={defaultOpen} foldable={hasBody} aria-label={`Tool: ${toolName}`}>
      <ActivityTrigger>
        <ActivityHeadline icon={<ToolIcon aria-hidden />} label={label} detail={detail} />
      </ActivityTrigger>
      <ActivityContent>
        {showsCommand && command ? (
          <ToolCallCommand command={command} />
        ) : (
          <ToolCallArguments toolName={toolName} args={args} argsText={argsText} hideArguments={hideArguments} />
        )}
        {output !== undefined && (
          <section aria-label="Tool output">
            <ToolCallOutput text={output} error={status === 'error'} />
          </section>
        )}
      </ActivityContent>
    </Activity>
  );
}

const meta = {
  title: 'AI/Tools/Call',
  component: ToolBlocksExample,
  decorators: [
    Story => (
      <div className="w-full max-w-3xl p-4">
        <Story />
      </div>
    ),
  ],
  args: { toolName: 'view', args: { path: 'src/agent.ts' }, status: 'idle', defaultOpen: true },
  argTypes: {
    argsText: { description: 'Partial streamed arguments, used before structured args are available.' },
    hideArguments: { description: 'Hides ordinary arguments while keeping edit previews.', control: 'boolean' },
    commandOnly: { description: 'Shows the command line instead of all JSON arguments, as Factory does.' },
  },
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          '`Activity` composed with the tool blocks from `components/ai/tool-call`, the way Studio and Factory each build a tool line. `ToolBlocksExample` exists only in this story; import `presentTool`, `ToolCallArguments`, `ToolCallCommand`, `ToolCallOutput` and `ToolCallGroup` instead. Apps normalize their tool data and choose which output to show; these blocks own presentation and copying. Results show in full, including successful edit results, and scroll inside their box. Approval actions are also shared; requests and lifecycle stay with each app.',
      },
    },
  },
} satisfies Meta<typeof ToolBlocksExample>;

export default meta;
type Story = StoryObj<typeof meta>;

export const ArgumentsAndResult: Story = { args: { output: 'export const count = 1;' } };

const editArguments = { path: 'src/agent.ts', old_string: 'const count = 1;', new_string: 'const count = 2;' };

export const SuccessfulEditWithResult: Story = {
  args: { toolName: 'edit_file', args: editArguments, output: 'Updated src/agent.ts successfully.' },
  parameters: {
    docs: {
      description: { story: 'A successful edit keeps its result, such as diagnostics, beside the file change.' },
    },
  },
};

export const EditPreviewOnly: Story = {
  args: { toolName: 'edit_file', args: editArguments },
  parameters: { docs: { description: { story: 'Before its result arrives, an edit shows only the file change.' } } },
};

/** The change that was tried stays beside the error. */
export const FailedEdit: Story = {
  args: {
    toolName: 'edit_file',
    args: editArguments,
    status: 'error',
    output: 'Permission denied: src/agent.ts',
  },
};

export const RunningCommand: Story = {
  args: {
    toolName: 'execute_command',
    args: { command: 'pnpm test' },
    commandOnly: true,
    status: 'running',
    output: 'Running tests…',
  },
  parameters: { docs: { description: { story: 'Factory combines the command line with live shell output.' } } },
};

export const CommandWithAllArguments: Story = {
  args: {
    toolName: 'execute_command',
    args: { command: 'pnpm test', cwd: '/workspace', timeout: 30000 },
    output: 'Tests passed',
  },
  parameters: { docs: { description: { story: 'Studio keeps every argument available for inspection and copying.' } } },
};

/** Arguments still arriving show as raw text. */
export const PartialArguments: Story = {
  args: { args: undefined, argsText: '{"path":"src/agent', status: 'running' },
};

/** Arguments hidden, leaving only the result. */
export const ResultOnly: Story = {
  args: { hideArguments: true, output: 'Agent source loaded.' },
};

export const EmptyArguments: Story = {
  args: { toolName: 'list_agents', args: {} },
  parameters: {
    docs: {
      description: {
        story: 'A tool called without arguments has nothing to open, so the line has no disclosure.',
      },
    },
  },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).queryByRole('button')).not.toBeInTheDocument();
  },
};

/** Long output scrolls, and copying takes all of it. */
export const LongOutput: Story = {
  args: {
    output: 'A long tool result with the full content available through copy.\n'.repeat(50),
  },
  play: async ({ canvasElement, args }) => {
    const user = userEvent.setup();
    const output = within(canvasElement).getByRole('region', { name: 'Tool output' });
    await user.click(within(output).getByRole('button', { name: 'Copy to clipboard' }));
    await expect(await navigator.clipboard.readText()).toBe(args.output);
  },
};

const readStep: ToolBlocksExampleProps = {
  toolName: 'view',
  args: { path: 'src/agent.ts' },
  status: 'idle',
  hasResult: true,
  output: 'Agent source',
};
const searchStep: ToolBlocksExampleProps = {
  toolName: 'search_content',
  args: { pattern: 'TODO' },
  status: 'idle',
  hasResult: true,
  output: 'No matches',
};
const commandStep: ToolBlocksExampleProps = {
  toolName: 'execute_command',
  args: { command: 'pnpm test' },
  status: 'idle',
  hasResult: true,
  output: 'Tests passed',
};
const completedSteps = [readStep, searchStep, commandStep];

function ToolGroupPreview({ steps }: { steps: ToolBlocksExampleProps[] }) {
  return (
    <ToolCallGroup steps={steps}>
      {steps.map(step => (
        <ToolBlocksExample key={step.toolName} {...step} />
      ))}
    </ToolCallGroup>
  );
}

/** Calls in a row fold into one line that counts them. */
export const CompletedGroup: Story = { render: () => <ToolGroupPreview steps={completedSteps} /> };

/** The folded line counts what worked, what failed and what never finished. */
export const MixedOutcomes: Story = {
  render: () => (
    <ToolGroupPreview
      steps={[
        readStep,
        { ...searchStep, status: 'error', hasResult: false, output: 'Search failed: permission denied' },
        { ...commandStep, hasResult: false, output: undefined },
      ]}
    />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const group = canvas.getByRole('group', { name: 'Tool group: 3 steps' });
    for (const outcome of ['1 OK', '1 failed', '1 incomplete']) {
      await expect(within(group).getByText(outcome)).toBeVisible();
    }
    await userEvent.click(within(group).getByRole('button'));
    const failed = canvas.getByRole('group', { name: 'Tool: search_content' });
    await userEvent.click(within(failed).getByRole('button'));
    await expect(within(failed).getByText('Search failed: permission denied')).toBeVisible();
  },
};

/** The folded line names the call that is running. */
export const RunningGroup: Story = {
  render: () => (
    <ToolGroupPreview
      steps={[readStep, searchStep, { ...commandStep, status: 'running', hasResult: false, output: 'Running tests…' }]}
    />
  ),
};
