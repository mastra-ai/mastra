import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { ThemeProvider } from '../ThemeProvider';
import { EnvVariablesField } from './env-variables-field';

const meta: Meta<typeof EnvVariablesField> = {
  title: 'Design System/Composite/EnvVariablesField',
  component: EnvVariablesField,
  parameters: { layout: 'padded' },
  decorators: [
    Story => (
      <ThemeProvider defaultTheme="dark" storageKey="storybook-env-variables-field">
        <div className="flex max-w-120">
          <Story />
        </div>
      </ThemeProvider>
    ),
  ],
};

export default meta;
type Story = StoryObj<typeof EnvVariablesField>;

/** A line to fill in: the example shows where the key goes, and Copy takes only `NAME=`. */
export const ToFillIn: Story = {
  args: { variables: [{ name: 'ANTHROPIC_API_KEY', example: 'sk-ant-…' }] },
};

/** A new key and its URL, the key masked until revealed. */
export const CreatedKey: Story = {
  render: function CreatedKey() {
    const [revealed, setRevealed] = useState(false);
    return (
      <EnvVariablesField
        revealed={revealed}
        onRevealedChange={setRevealed}
        variables={[
          { name: 'MASTRA_GATEWAY_API_KEY', value: 'msk-3f9a1c7e2b5d8f4a6c0e5f3a', secret: true },
          { name: 'MASTRA_GATEWAY_URL', value: 'https://gateway-api.mastra.ai' },
        ]}
      />
    );
  },
};
