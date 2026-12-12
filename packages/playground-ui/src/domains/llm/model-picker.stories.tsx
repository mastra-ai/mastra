import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { gatewayCreditsPickerNotice } from './gateway-credits-picker-notice';
import { ModelPicker } from './model-picker';
import type { ModelPickerProvider, ModelPickerValue } from './model-picker-types';
import { Button } from '@/ds/components/Button';
import { InlineCode } from '@/ds/components/InlineCode';

const gateway: ModelPickerProvider = {
  id: 'mastra',
  name: 'Mastra Gateway',
  recommended: true,
  models: [
    { id: 'openai/gpt-5-mini', releaseDate: '2025-08-07' },
    { id: 'anthropic/claude-sonnet-4.6', releaseDate: '2026-02-17' },
    { id: 'google/gemini-2.5-flash', releaseDate: '2025-06-17' },
  ],
};
const openai: ModelPickerProvider = {
  id: 'openai',
  name: 'OpenAI',
  models: [
    { id: 'gpt-5', releaseDate: '2025-08-07' },
    { id: 'gpt-5-mini', releaseDate: '2025-08-07' },
  ],
};
const anthropic: ModelPickerProvider = {
  id: 'anthropic',
  name: 'Anthropic',
  connected: false,
  notice: {
    message: (
      <>
        Set <InlineCode>ANTHROPIC_API_KEY</InlineCode> to use Anthropic
      </>
    ),
    action: (
      <Button variant="link" size="sm">
        How to set it up
      </Button>
    ),
  },
  models: [{ id: 'claude-sonnet-4-6', releaseDate: '2026-02-17' }],
};

function Picker({ providers, initial }: { providers: ModelPickerProvider[]; initial: ModelPickerValue }) {
  const [value, setValue] = useState(initial);
  return <ModelPicker providers={providers} value={value} onValueChange={setValue} side="bottom" align="start" />;
}

const meta = {
  title: 'Domains/LLM/ModelPicker',
  component: Picker,
  parameters: {
    layout: 'centered',
    docs: {
      description: {
        component:
          "A provider's `notice` says what stops its models from running. The trigger turns the warning color while the picked model's provider has one, and the notice shows under the filters. A `recommended` provider stays in the filters, connected or not.",
      },
    },
  },
} satisfies Meta<typeof Picker>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: { providers: [gateway, openai, anthropic], initial: { provider: 'mastra', model: 'openai/gpt-5-mini' } },
};

/** The Gateway has no credits: the host sells them in place, so the notice's action is a button. */
export const NoCredits: Story = {
  args: {
    providers: [
      {
        ...gateway,
        notice: gatewayCreditsPickerNotice({ outOfCredits: true, onAddCredits: () => {} }),
      },
      openai,
    ],
    initial: { provider: 'mastra', model: 'openai/gpt-5-mini' },
  },
};

/** The Gateway has no credits and the host links out to buy them, so the notice's action is a link. */
export const NoCreditsLink: Story = {
  args: {
    ...NoCredits.args,
    providers: [
      {
        ...gateway,
        notice: gatewayCreditsPickerNotice({ outOfCredits: true, addCreditsUrl: 'https://example.com/credits' }),
      },
      openai,
    ],
  },
};

/** The picked model's provider has no key. */
export const MissingKey: Story = {
  args: { providers: [gateway, openai, anthropic], initial: { provider: 'anthropic', model: 'claude-sonnet-4-6' } },
};
