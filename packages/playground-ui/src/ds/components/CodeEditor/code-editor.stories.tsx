import type { Meta, StoryObj } from '@storybook/react-vite';
import { TooltipProvider } from '../Tooltip';
import { CodeEditor } from './code-editor';
import type { JsonSchema } from '@/lib/json-schema';

const meta: Meta<typeof CodeEditor> = {
  title: 'Design System/Composite/CodeEditor',
  component: CodeEditor,
  decorators: [
    Story => (
      <TooltipProvider>
        <Story />
      </TooltipProvider>
    ),
  ],
  parameters: {
    layout: 'centered',
  },
  argTypes: {
    showCopyButton: {
      control: { type: 'boolean' },
    },
    language: {
      control: { type: 'select' },
      options: ['json', 'markdown'],
    },
    highlightVariables: {
      control: { type: 'boolean' },
    },
    lineWrapping: {
      control: { type: 'boolean' },
    },
    variant: {
      control: { type: 'select' },
      options: ['default', 'embedded', 'inline', 'prose', 'inset', 'raised'],
    },
  },
};

export default meta;
type Story = StoryObj<typeof CodeEditor>;

export const Default: Story = {
  args: {
    data: {
      name: 'my-agent',
      model: 'gpt-4',
      temperature: 0.7,
    },
    className: 'w-[400px]',
  },
};

export const WithValue: Story = {
  args: {
    value: `{
  "name": "workflow-1",
  "steps": [
    { "id": "step-1", "type": "trigger" },
    { "id": "step-2", "type": "action" }
  ]
}`,
    className: 'w-[400px]',
  },
};

export const ComplexData: Story = {
  args: {
    data: {
      agent: {
        name: 'Customer Support',
        model: 'gpt-4-turbo',
        settings: {
          temperature: 0.7,
          maxTokens: 4096,
          topP: 1,
        },
      },
      tools: ['search', 'calculator', 'web-browser'],
      memory: {
        enabled: true,
        type: 'conversation',
      },
    },
    className: 'w-[500px]',
  },
};

export const ArrayData: Story = {
  args: {
    data: [
      { id: 1, name: 'Agent 1', status: 'active' },
      { id: 2, name: 'Agent 2', status: 'inactive' },
      { id: 3, name: 'Agent 3', status: 'active' },
    ],
    className: 'w-[400px]',
  },
};

export const FocusedDefault: Story = {
  args: {
    data: [
      { id: 1, name: 'Agent 1', status: 'active' },
      { id: 2, name: 'Agent 2', status: 'inactive' },
      { id: 3, name: 'Agent 3', status: 'active' },
    ],
    className: 'w-150',
  },
  play: async ({ canvasElement }) => {
    canvasElement.querySelector<HTMLElement>('[role="textbox"]')?.focus();
  },
};

export const FocusedEmbedded: Story = {
  args: {
    value: `Use the agent instructions below.

- Keep answers concise
- Ask before taking destructive actions
- Prefer tool-backed evidence over assumptions`,
    variant: 'embedded',
    language: 'markdown',
    lineNumbers: false,
    showCopyButton: false,
    className: 'min-h-24 w-150',
  },
  play: async ({ canvasElement }) => {
    canvasElement.querySelector<HTMLElement>('[role="textbox"]')?.focus();
  },
};

export const FocusedEmbeddedInBlock: Story = {
  args: {
    value: `Use the agent instructions below.

- Keep answers concise
- Ask before taking destructive actions
- Prefer tool-backed evidence over assumptions`,
    variant: 'embedded',
    language: 'markdown',
    lineNumbers: false,
    showCopyButton: false,
    className: 'min-h-24',
  },
  render: args => (
    <div className="w-150 rounded-md border border-border bg-card p-3">
      <CodeEditor {...args} />
    </div>
  ),
  play: async ({ canvasElement }) => {
    canvasElement.querySelector<HTMLElement>('[role="textbox"]')?.focus();
  },
};

export const WithoutCopyButton: Story = {
  args: {
    data: { message: 'Hello, World!' },
    showCopyButton: false,
    className: 'w-75',
  },
};

export const LargeContent: Story = {
  args: {
    data: {
      workflow: {
        id: 'wf-123',
        name: 'Data Processing Pipeline',
        description: 'A workflow that processes and transforms data',
        steps: [
          { id: 's1', type: 'trigger', config: { event: 'webhook' } },
          { id: 's2', type: 'transform', config: { operation: 'map' } },
          { id: 's3', type: 'validate', config: { schema: 'output' } },
          { id: 's4', type: 'output', config: { destination: 'database' } },
        ],
        metadata: {
          created: '2026-01-14',
          updated: '2026-01-14',
          version: '1.0.0',
        },
      },
    },
    className: 'w-[600px] max-h-[400px]',
  },
  parameters: {
    docs: {
      description: {
        story: 'Capped with `max-h-*`, the editor scrolls as one box instead of clipping its last lines.',
      },
    },
  },
};

export const LargeJson: Story = {
  args: {
    data: {
      runId: 'run_01J8Z3',
      status: 'success',
      input: {
        customer: { id: 'cus_42', name: 'Ada Lovelace', email: 'ada@example.com', tier: 'enterprise' },
        query: 'Summarize last quarter invoices',
      },
      steps: [
        {
          id: 'fetch-invoices',
          status: 'success',
          output: {
            invoices: [
              { id: 'inv_1', amount: 1200, currency: 'USD', lines: [{ sku: 'seat', qty: 10 }] },
              { id: 'inv_2', amount: 860, currency: 'USD', lines: [{ sku: 'seat', qty: 7 }] },
            ],
          },
        },
        {
          id: 'summarize',
          status: 'success',
          output: {
            summary: 'Two invoices totalling 2060 USD.',
            usage: { inputTokens: 1432, outputTokens: 96, totalTokens: 1528 },
          },
        },
      ],
      metadata: {
        model: { provider: 'openai', id: 'gpt-4o-mini' },
        timings: { startedAt: '2026-10-22T09:00:00Z', finishedAt: '2026-10-22T09:00:03Z', durationMs: 3120 },
        tags: ['billing', 'summary'],
      },
    },
    className: 'w-[600px] h-[400px]',
  },
};

export const WithoutLineWrapping: Story = {
  args: {
    data: {
      output:
        'https://example.com/search?q=this-is-a-very-long-url-with-structured-query-parameters-that-should-stay-on-one-line-for-inspection&filter=recent&sort=created_at_desc',
    },
    lineWrapping: false,
    className: 'w-[400px]',
  },
};

export const MarkdownWithVariables: Story = {
  args: {
    value: `# Agent Instructions

You are a helpful assistant for {{companyName}}.

## Context
- User: {{userName}}
- Role: {{userRole}}

## Guidelines

1. Always greet the user by their name: {{userName}}
2. Use the company context: {{companyContext}}
3. Respond in the user's preferred language: {{preferredLanguage}}

## Example Response

Hello {{userName}}, welcome to {{companyName}}! How can I help you today?`,
    language: 'markdown',
    highlightVariables: true,
    className: 'w-[600px]',
  },
};

export const MarkdownWithoutVariables: Story = {
  args: {
    value: `# Simple Markdown

This is a markdown editor without variable highlighting.

## Features

- Syntax highlighting for markdown
- Code blocks support
- Line wrapping enabled

\`\`\`javascript
const greeting = "Hello, World!";
console.log(greeting);
\`\`\`

Regular text continues here.`,
    language: 'markdown',
    highlightVariables: false,
    className: 'w-[600px]',
  },
};

const sampleSchema: JsonSchema = {
  type: 'object',
  properties: {
    userName: { type: 'string', description: 'The name of the user' },
    userEmail: { type: 'string', description: 'User email address' },
    companyName: { type: 'string', description: 'The company name' },
    context: {
      type: 'object',
      description: 'Additional context information',
      properties: {
        role: { type: 'string', description: 'User role in the organization' },
        department: { type: 'string', description: 'Department name' },
        permissions: {
          type: 'array',
          description: 'List of user permissions',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Permission name' },
              level: { type: 'number', description: 'Permission level' },
            },
          },
        },
      },
    },
    settings: {
      type: 'object',
      description: 'User settings',
      properties: {
        language: { type: 'string', description: 'Preferred language' },
        timezone: { type: 'string', description: 'User timezone' },
        notifications: { type: 'boolean', description: 'Enable notifications' },
      },
    },
  },
};

export const MarkdownWithAutocomplete: Story = {
  args: {
    value: `# Agent Instructions

You are a helpful assistant for .

## User Context
- Name:
- Role:

## Guidelines

1. Greet the user by name
2. Use their preferred language:
3. Respect their timezone:

Type {{ to see autocomplete suggestions for available variables.`,
    language: 'markdown',
    highlightVariables: true,
    schema: sampleSchema,
    className: 'w-[600px] h-[400px]',
  },
  parameters: {
    docs: {
      description: {
        story:
          'Demonstrates the variable autocomplete feature. Type `{{` to trigger the autocomplete popup showing available variables derived from the schema.',
      },
    },
  },
};

export const Prose: Story = {
  args: {
    value: 'You are a helpful assistant.\n\nExplain your decisions clearly and ask for missing context when needed.',
    language: 'markdown',
    font: 'body',
    variant: 'prose',
    lineNumbers: false,
    showCopyButton: false,
    'aria-label': 'Instructions',
    className: 'w-80 max-w-full',
  },
  parameters: {
    docs: {
      description: {
        story: 'The `prose` variant: prose typed into a form, with the Textarea surface and radius and no gutter.',
      },
    },
  },
};

const payload = {
  runId: 'run_01J8Z3',
  status: 'success',
  output: { summary: 'Two invoices totalling 2060 USD.' },
};

export const Inset: Story = {
  args: {
    data: payload,
    variant: 'inset',
    editable: false,
    lineNumbers: false,
    className: 'w-[400px]',
  },
  parameters: {
    docs: {
      description: {
        story: 'A read-only payload in a box inside a card or a panel, with the `CardInset` fill and radius.',
      },
    },
  },
};

export const Raised: Story = {
  args: {
    data: payload,
    variant: 'raised',
    editable: false,
    lineNumbers: false,
    className: 'w-[400px]',
  },
  parameters: {
    docs: {
      description: {
        story: 'A read-only payload that stands on its own as a raised card.',
      },
    },
  },
};

export const Inline: Story = {
  args: {
    ...Prose.args,
    variant: 'inline',
    'aria-label': 'Skill instructions',
  },
};
