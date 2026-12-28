import type { StoredPromptBlockResponse } from '@mastra/client-js';
import { TooltipProvider } from '@mastra/playground-ui/components/Tooltip';
import { AgentCMSBlocks, AgentCMSBlocksLayout } from '@mastra/playground-ui/domains/instruction-blocks';
import type { JsonSchema } from '@mastra/playground-ui/utils/json-schema';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';

import { createInstructionBlock, createRefInstructionBlock } from '../agent-edit-page/utils/form-validation';
import type { InstructionBlock } from '../agent-edit-page/utils/form-validation';

const meta: Meta<typeof AgentCMSBlocks> = {
  title: 'Domain/Agents/AgentCMSBlocks',
  component: AgentCMSBlocks,
  parameters: {
    layout: 'centered',
  },
  tags: ['autodocs'],
};

export default meta;
type Story = StoryObj<typeof AgentCMSBlocks>;

const complexSchema: JsonSchema = {
  type: 'object',
  properties: {
    user: {
      type: 'object',
      title: 'User',
      properties: {
        email: { type: 'string', title: 'Email' },
        roles: {
          type: 'array',
          title: 'Roles',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', title: 'Role Name' },
              permissions: { type: 'string', title: 'Permissions' },
            },
          },
        },
        address: {
          type: 'object',
          title: 'Address',
          properties: {
            street: { type: 'string', title: 'Street' },
            city: { type: 'string', title: 'City' },
            country: { type: 'string', title: 'Country' },
            zipCode: { type: 'string', title: 'Zip Code' },
          },
        },
      },
    },
    metadata: {
      type: 'object',
      title: 'Metadata',
      properties: {
        createdAt: { type: 'string', title: 'Created At' },
        updatedAt: { type: 'string', title: 'Updated At' },
        version: { type: 'number', title: 'Version' },
      },
    },
  },
};

const tonePromptBlock: StoredPromptBlockResponse = {
  id: 'tone',
  status: 'published',
  activeVersionId: 'tone-v1',
  createdAt: '2026-06-16T00:00:00.000Z',
  updatedAt: '2026-06-16T00:00:00.000Z',
  name: 'Tone',
  description: 'How we sound',
  content: 'Be warm and brief.',
};

/** Stands in for the host: every reference shows the Tone prompt, the picker offers it, and saves go nowhere. */
const StoryBlocks = ({
  items,
  onChange,
  placeholder,
}: {
  items: Array<InstructionBlock>;
  onChange: (items: Array<InstructionBlock>) => void;
  placeholder: string;
}) => (
  <AgentCMSBlocks items={items} onChange={onChange} schema={complexSchema}>
    <AgentCMSBlocksLayout
      list={
        <AgentCMSBlocks.List>
          {items.map(block =>
            block.type === 'prompt_block_ref' ? (
              <AgentCMSBlocks.Ref key={block.id} block={block} promptBlock={tonePromptBlock} onSaveContent={() => {}} />
            ) : (
              <AgentCMSBlocks.Text
                key={block.id}
                block={block}
                placeholder={placeholder}
                onCreatePromptBlock={async () => ({ id: tonePromptBlock.id })}
              />
            ),
          )}
        </AgentCMSBlocks.List>
      }
      addMenu={
        <AgentCMSBlocks.AddMenu
          picker={<AgentCMSBlocks.Picker blocks={[tonePromptBlock]} page={0} hasMore={false} onPageChange={() => {}} />}
        />
      }
    />
  </AgentCMSBlocks>
);

const InteractiveExample = () => {
  const [items, setItems] = useState<Array<InstructionBlock>>([
    createInstructionBlock('You are a helpful assistant that answers questions about programming.'),
    createInstructionBlock('Always be polite and professional in your responses.'),
    createRefInstructionBlock(tonePromptBlock.id),
  ]);

  return (
    <div className="w-[800px]">
      <TooltipProvider>
        <StoryBlocks items={items} onChange={setItems} placeholder="Enter content" />
      </TooltipProvider>

      <div className="mt-4 rounded-lg bg-background p-3">
        <p className="mb-2 text-caption text-muted-foreground">Current state:</p>
        <pre className="text-caption whitespace-pre-wrap text-foreground">{JSON.stringify(items, null, 2)}</pre>
      </div>
    </div>
  );
};

export const Default: Story = {
  render: () => <InteractiveExample />,
};

const EmptyExample = () => {
  const [items, setItems] = useState<Array<InstructionBlock>>([]);

  return (
    <div className="w-[500px]">
      <TooltipProvider>
        <StoryBlocks items={items} onChange={setItems} placeholder="Add your first content block" />
      </TooltipProvider>
    </div>
  );
};

export const Empty: Story = {
  render: () => <EmptyExample />,
};

const SingleBlockExample = () => {
  const [items, setItems] = useState<Array<InstructionBlock>>([
    createInstructionBlock('Single content block with some text.'),
  ]);

  return (
    <div className="w-[500px]">
      <TooltipProvider>
        <StoryBlocks items={items} onChange={setItems} placeholder="Enter content" />
      </TooltipProvider>
    </div>
  );
};

export const SingleBlock: Story = {
  render: () => <SingleBlockExample />,
};
