import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { SkillSimpleForm } from './skill-simple-form';

const skill = {
  name: 'release-notes',
  description: 'Draft release notes from merged PRs',
  instructions: '# Release notes\n\nGroup merged PRs by package.\n\n- Lead with breaking changes\n- Link each PR',
};

function Form({ readOnly }: { readOnly?: boolean }) {
  const [name, setName] = useState(skill.name);
  const [description, setDescription] = useState(skill.description);
  const [instructions, setInstructions] = useState(skill.instructions);
  return (
    <SkillSimpleForm
      name={name}
      onNameChange={setName}
      description={description}
      onDescriptionChange={setDescription}
      instructions={instructions}
      onInstructionsChange={setInstructions}
      readOnly={readOnly}
      files={['SKILL.md', 'examples/table.md', 'scripts/build-table.ts']}
    />
  );
}

const meta = {
  title: 'Domains/Skills/Skill simple form',
  parameters: {
    docs: {
      description: {
        component:
          'The labelled skill form Studio and Managed Agents use in drawers and dialogs. Instructions use the same `MarkdownEditor` as the Factory skill editor.',
      },
    },
  },
  decorators: [Story => <div className="mx-auto max-w-xl p-6">{Story()}</div>],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const Editable: Story = { render: () => <Form /> };
export const ReadOnly: Story = { render: () => <Form readOnly /> };
