import type { Meta, StoryObj } from '@storybook/react-vite';

import { Code } from './code';

const meta: Meta<typeof Code> = {
  title: 'Design System/Elements/Code',
  component: Code,
  decorators: [
    Story => (
      <div className="w-full p-4 font-mono text-caption text-foreground">
        <Story />
      </div>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          'Low-level syntax-highlighted renderer shared by `CodeBlock` and `MarkdownRenderer`. Renders a bare `<pre><code>` with CSS-driven colors (`syntax-*` role classes backed by `--syntax-*` variables, the same palette as the editors) — no chrome, no copy button. Prefer `CodeBlock` unless you are building a custom code surface.',
      },
    },
  },
};

export default meta;
type Story = StoryObj<typeof Code>;

const tsSnippet = `import { Agent } from '@mastra/core/agent';\n\nexport const agent = new Agent({\n  name: 'assistant',\n  instructions: 'You are a helpful assistant.',\n});`;

export const Default: Story = {
  render: () => <Code code={tsSnippet} lang="typescript" />,
};

export const PlainFallback: Story = {
  render: () => <Code code="No language given, rendered as plain text." />,
};

export const Json: Story = {
  render: () => (
    <Code code={`{\n  "name": "weather-agent",\n  "tools": ["weatherTool"],\n  "memory": true\n}`} lang="json" />
  ),
};

export const Python: Story = {
  render: () => <Code code={`def forecast(city: str) -> dict:\n    return {"city": city, "temp": 21}`} lang="python" />,
};

const logLines = [
  '[12:04:31] fetch https://api.example.com/v1/weather?city=Paris&units=metric&lang=en&include=hourly,daily,alerts',
  '[12:04:32] 200 OK in 412ms',
  '[12:04:32] parsed 48 hourly entries',
].join('\n');

/** `inset` sets the code in its own box; `overflow="wrap"` breaks a long line, and a `max-h-*` scrolls. */
export const InsetLog: Story = {
  render: () => (
    <div className="flex w-120 flex-col gap-4">
      <Code code={logLines} size="caption" overflow="wrap" inset className="max-h-20" />
      <Code code={logLines} size="caption" overflow="scroll" inset />
    </div>
  ),
};

/** `tone` inks the code: `destructive` for an error, `muted` for a detail. `size="meta"` for a dense block. */
export const Tones: Story = {
  render: () => (
    <div className="flex w-120 flex-col gap-4">
      <Code
        code="TypeError: Cannot read properties of undefined (reading 'id')"
        size="caption"
        tone="destructive"
        inset
      />
      <Code code={'{\n  "retry": 3\n}'} lang="json" size="meta" tone="muted" />
    </div>
  ),
};
