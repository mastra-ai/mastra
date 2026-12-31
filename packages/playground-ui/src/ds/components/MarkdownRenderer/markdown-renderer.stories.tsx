import type { Meta, StoryObj } from '@storybook/react-vite';
import { useEffect, useState } from 'react';
import { TooltipProvider } from '../Tooltip';
import { MarkdownRenderer } from './markdown-renderer';

const meta: Meta<typeof MarkdownRenderer> = {
  title: 'Design System/Composite/MarkdownRenderer',
  component: MarkdownRenderer,
  decorators: [
    (Story, { parameters }) => (
      <TooltipProvider>
        <div className={parameters.layout === 'fullscreen' ? 'p-4' : 'w-150 max-w-[calc(100vw-2rem)] p-4'}>
          <Story />
        </div>
      </TooltipProvider>
    ),
  ],
  parameters: {
    layout: 'centered',
  },
};

export default meta;
type Story = StoryObj<typeof MarkdownRenderer>;

export const Default: Story = {
  args: {
    children: 'This is a simple paragraph of **markdown** text with some *emphasis*.',
  },
};

export const Headings: Story = {
  args: {
    children: `# Heading 1
## Heading 2
### Heading 3
#### Heading 4
##### Heading 5

Regular paragraph text.`,
  },
};

export const Lists: Story = {
  args: {
    children: `## Unordered List
- First item
- Second item
- Third item with **bold**

## Ordered List
1. Step one
2. Step two
3. Step three`,
  },
};

export const CodeBlocks: Story = {
  args: {
    children: `Here's an inline \`code\` example.

\`\`\`javascript
const agent = new Agent({
  name: 'MyAgent',
  model: 'gpt-4',
  temperature: 0.7,
});

await agent.run('Hello, world!');
\`\`\`

And here's some Python:

\`\`\`python
def greet(name):
    return f"Hello, {name}!"
\`\`\``,
  },
};

export const Links: Story = {
  args: {
    children: `Check out the [Mastra documentation](https://mastra.ai/docs) for more information.

You can also visit [GitHub](https://github.com) for source code.`,
  },
};

export const Blockquotes: Story = {
  args: {
    children: `> This is a blockquote that contains some important information.
> It can span multiple lines.

Regular text after the quote.`,
  },
};

export const Tables: Story = {
  args: {
    children: `## Agent Comparison

| Agent Name | Model | Temperature | Max Tokens |
|------------|-------|-------------|------------|
| Support | GPT-4 | 0.7 | 4096 |
| Sales | GPT-4-Turbo | 0.5 | 2048 |
| Research | Claude-3 | 0.9 | 8192 |`,
  },
};

const FACTORY_TABLE = `One factory, **Acme Platform**, with 19 cards.

| Board | Stage | Cards |
| --- | --- | --- |
| Work | Intake | 4 (one is linked to a GitHub issue) |
| Work | Triage | 2 |
| Work | Planning | 2 |
| Work | Building | 2 |
| Work | Review | 2 |
| Work | PR review | 1 (linked to a PR) |
| Work | Done / Canceled | 2 / 1 |
| Review | Intake / Reviewing / Done | 1 / 1 / 1 (all linked to PRs) |`;

export const ChatTable: Story = {
  args: {
    children: FACTORY_TABLE,
  },
};

export const SingleColumnTable: Story = {
  args: {
    children: `| Stage |
| --- |
| Intake |
| Planning |
| Building |`,
  },
};

export const ComplexDocument: Story = {
  args: {
    children: `# Getting Started with Mastra

Mastra is a **powerful framework** for building AI agents.

## Installation

First, install the package:

\`\`\`bash
npm install @mastra/core
\`\`\`

## Quick Start

Here's a simple example:

\`\`\`typescript
import { Agent } from '@mastra/core';

const agent = new Agent({
  name: 'MyAgent',
  model: 'gpt-4',
});
\`\`\`

## Features

- **Easy setup** - Get started in minutes
- **Flexible** - Works with any LLM
- **Extensible** - Add custom tools and integrations

> Note: Make sure you have your API keys configured before running.

For more details, check out the [documentation](https://mastra.ai/docs).`,
  },
};

/** An agent reply as chat shows it: prose and tables at `body-sm`, with bold and headings at bold (700) so they read apart from it. */
export const ChatReply: Story = {
  args: {
    children: `Here is what I can do in your workspace. I can create, edit and organize most things, with a few **limits** noted at the end.

### Creating things

- **Collections**: creates folders, including nested ones.
- **Questions and metrics**: writes the query, picks a chart type and saves it to a collection.
- **Dashboards**: lays out cards and adds filters.

### Editing things

- **Questions and metrics**: rename, change the description or chart type, swap the query, move to another collection, or archive.
- **Dashboards**: rename, move, archive, and add, remove or reorder cards.
  - Cards keep their *filters* when moved, and a \`card_id\` never changes.

#### Limits

1. I can't delete anything permanently; archived items stay restorable.
2. Run \`npm run sync\` after a schema change. See the [sync guide](https://mastra.ai/docs) for details.

> **Note:** Changes made here show up for everyone with access to the collection.

| Item | Create | Edit |
| --- | --- | --- |
| **Collections** | Yes | Rename, move |
| Questions | Yes | Everything |`,
  },
};

const EVERY_ELEMENT = `# Heading 1

A paragraph with **bold**, *emphasis*, ~~struck text~~, \`inline code\` and a [link](https://mastra.ai/docs), long enough to wrap onto a second line.

A second paragraph.

## Heading 2

- First item
- Second item
  - Nested item
    - Third level
- Last item

### Heading 3

1. First step
2. Second step

   A paragraph inside the step.

3. Third step

#### Heading 4

- [x] Done
- [ ] Open

##### Heading 5

> A quote that stands apart.
>
> Its second paragraph.

###### Heading 6

| Board | Stage | Cards |
| --- | --- | --- |
| **Work** | Intake | 4 |
| Review | Done | 1 |

---

\`\`\`ts
const agent = new Agent({ name: 'Reviewer' });
await agent.generate('Review this change');
\`\`\`

![Mastra logo](https://github.com/mastra-ai.png?size=96)

A last paragraph.`;

/** Both sizes with every element markdown can draw. Their text sizes and gaps are the `--markdown-*` variables at the top of `markdown-renderer.css`. */
export const Sizes: Story = {
  parameters: { layout: 'fullscreen' },
  render: () => (
    <div className="grid gap-8 md:grid-cols-2">
      <MarkdownRenderer>{EVERY_ELEMENT}</MarkdownRenderer>
      <MarkdownRenderer size="caption">{EVERY_ELEMENT}</MarkdownRenderer>
    </div>
  ),
};

/** `size="caption"` for markdown inside a detail or a fold; `tone="muted"` for text that steps back. Bold text and links keep their ink. */
export const CaptionMuted: Story = {
  args: {
    size: 'caption',
    tone: 'muted',
    children: 'A suggested reply, **set back** from the answer, with a [link](https://mastra.ai) that keeps its ink.',
  },
};

const TWO_LINE_PROSE = `Read the whole diff before
writing a single comment.

- **Tests**
  Run the ones the change touches.
- **Scope**\\
  Name what does not belong.`;

/** A message keeps each newline. A file cut at a column width sets `hardWrapped`, and joins them unless it asks for a break. */
export const LineBreaks: Story = {
  render: () => (
    <div className="grid gap-8 md:grid-cols-2">
      <MarkdownRenderer>{TWO_LINE_PROSE}</MarkdownRenderer>
      <MarkdownRenderer hardWrapped>{TWO_LINE_PROSE}</MarkdownRenderer>
    </div>
  ),
};

export const HorizontalRule: Story = {
  args: {
    children: `## Section One

Some content here.

---

## Section Two

More content after the divider.`,
  },
};

const STREAMED_REPLY = `Here is what I found in the router.

The redirect runs before the session is read, so a signed-in visitor is sent to
the login page and back again.

\`\`\`ts
if (!session) return redirect('/login');
\`\`\`

Moving the guard below the loader fixes it.`;

/** Chunks land in clumps, the way a proxy flushes them, not one word at a time. */
function useReplay(reply: string): string {
  const [text, setText] = useState('');

  useEffect(() => {
    let landed = 0;
    const timer = setInterval(() => {
      landed = Math.min(reply.length, landed + 12 + Math.floor(Math.random() * 45));
      setText(reply.slice(0, landed));
      if (landed === reply.length) clearInterval(timer);
    }, 130);

    return () => clearInterval(timer);
  }, [reply]);

  return text;
}

function ArrivingReply() {
  const arriving = useReplay(STREAMED_REPLY);

  return <MarkdownRenderer streaming={arriving !== STREAMED_REPLY}>{arriving}</MarkdownRenderer>;
}

function StreamCadence() {
  const [run, setRun] = useState(0);

  return (
    <div className="flex flex-col gap-4">
      <button
        type="button"
        onClick={() => setRun(count => count + 1)}
        className="self-start rounded-md border border-border px-3 py-1 text-caption text-foreground"
      >
        Replay
      </button>
      <ArrivingReply key={run} />
    </div>
  );
}

/** The clumps the replay feeds in should not be readable in the cadence that comes out. */
export const Streaming: Story = {
  render: () => <StreamCadence />,
};
