import type { Meta, StoryObj } from '@storybook/react-vite';
import { renderMcpApp, toolResult } from './mcp-app-story';
import type { McpAppStoryArgs } from './mcp-app-story';

/** The greeting app, opened by `showGreeting` and fetching its text with the app-only `getGreeting`. */
const meta = {
  title: 'Apps/Greeting',
  render: renderMcpApp,
  args: {
    app: 'greeting',
    toolName: 'showGreeting',
    toolInput: { name: 'Ada' },
    toolResult: toolResult({ name: 'Ada' }),
    tools: {
      getGreeting: ({ name }) => ({ greeting: `Hello, ${String(name)}, from the server!` }),
    },
  },
} satisfies Meta<McpAppStoryArgs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Greets: Story = {};

export const Loading: Story = {
  args: {
    tools: { getGreeting: () => new Promise(() => {}) },
  },
};

export const ServerError: Story = {
  args: {
    toolInput: { name: 'Mallory' },
    toolResult: toolResult({ name: 'Mallory' }),
    tools: {
      getGreeting: ({ name }) => {
        throw new Error(`No greeting for ${String(name)}`);
      },
    },
  },
};
