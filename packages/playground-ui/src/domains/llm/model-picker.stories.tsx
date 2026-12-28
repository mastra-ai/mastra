import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { gatewayCreditsPickerNotice } from './gateway-credits-picker-notice';
import { ModelNoticeLink } from './model-notice';
import { ModelPicker } from './model-picker';
import type { ModelPickerProps } from './model-picker';
import { ANTHROPIC_MODELS, GATEWAY_MODELS, OPENAI_MODELS } from './model-picker-story-data';
import type { ModelPickerProvider, ModelPickerValue } from './model-picker-types';
import { ThinkingLevelRamp } from '@/ds/components/ThinkingLevel';
import { ALL_LEVELS } from '@/ds/components/ThinkingLevel/thinking-level-story-data';
import type { Level } from '@/ds/components/ThinkingLevel/thinking-level-story-data';

const setUp = <ModelNoticeLink onClick={() => {}}>How to set it up?</ModelNoticeLink>;

const gateway: ModelPickerProvider = { id: 'mastra', name: 'Mastra Gateway', models: GATEWAY_MODELS };
const openai: ModelPickerProvider = { id: 'openai', name: 'OpenAI', models: OPENAI_MODELS };
const anthropic: ModelPickerProvider = {
  id: 'anthropic',
  name: 'Anthropic',
  connected: false,
  notice: { message: 'No API key', action: setUp },
  models: ANTHROPIC_MODELS,
};
const studio = [{ ...gateway, connected: false, notice: { message: 'No API key', action: setUp } }, openai, anthropic];

type PickerProps = Omit<ModelPickerProps, 'value' | 'onValueChange'> & { initial: ModelPickerValue; width?: number };

function Picker({ initial, width, ...props }: PickerProps) {
  const [value, setValue] = useState(initial);
  return (
    <div style={{ width }}>
      <ModelPicker {...props} value={value} onValueChange={setValue} side="bottom" align="start" />
    </div>
  );
}

const meta = {
  title: 'Domains/LLM/ModelPicker',
  component: Picker,
  parameters: {
    layout: 'centered',
    docs: {
      description: {
        component:
          "One provider's models by the lab that made them: each lab's featured models first, the rest behind \"Show all\". The provider sits under the list, with what stops its models from running (a provider's `notice`) and the fix.",
      },
    },
  },
} satisfies Meta<typeof Picker>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Studio: Mastra Gateway without a key, an OpenAI key set. */
export const Default: Story = {
  args: { providers: studio, initial: { provider: 'mastra', model: 'openai/gpt-5-mini' } },
};

/** A form field: as wide as the field, so each row shows the model's id too. */
export const Field: Story = {
  args: {
    appearance: 'field',
    width: 480,
    providers: studio,
    initial: { provider: 'openai', model: 'gpt-5.4-mini' },
  },
};

/** Only Mastra Gateway (Platform): the provider is named, with nothing to switch. */
export const GatewayOnly: Story = {
  args: { providers: [gateway], initial: { provider: 'mastra', model: 'openai/gpt-5-mini' } },
};

/** The Gateway has no credits: the host sells them in place, so the fix is a button. */
export const NoCredits: Story = {
  args: {
    providers: [{ ...gateway, notice: gatewayCreditsPickerNotice({ outOfCredits: true, onAddCredits: () => {} }) }],
    initial: { provider: 'mastra', model: 'openai/gpt-5-mini' },
  },
};

/** An agent saved with a `latest` alias: it lists while it's the picked one. */
export const AliasPicked: Story = {
  args: { providers: [gateway], initial: { provider: 'mastra', model: '~anthropic/claude-opus-latest' } },
};

function ThinkingSettings() {
  const [level, setLevel] = useState<Level>('medium');
  return <ThinkingLevelRamp options={ALL_LEVELS} value={level} label="Thinking" onChange={setLevel} />;
}

/** Factory: the thinking level under the list. */
export const WithSettings: Story = {
  args: {
    providers: [gateway, openai],
    initial: { provider: 'mastra', model: 'anthropic/claude-opus-4.8' },
    settings: <ThinkingSettings />,
  },
};
