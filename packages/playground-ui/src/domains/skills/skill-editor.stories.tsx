import type { Meta, StoryObj } from '@storybook/react-vite';
import { SkillEditor } from './skill-editor';
import { NEW_SKILL, useSkillEdits } from './use-skill-edits';

function Create() {
  const edits = useSkillEdits(NEW_SKILL);
  return (
    <SkillEditor
      edits={edits}
      status="Only this Factory gets the skill. Agents can load it from their next session."
      saving={false}
      onCreate={() => undefined}
    />
  );
}

function Edit() {
  const edits = useSkillEdits({
    description: 'Use when someone asks about a deal',
    instructions: '# Deal summaries\n\nAnswer as a short table.',
  });
  return (
    <SkillEditor
      edits={edits}
      status="Unsaved changes for this Factory. Running sessions keep the version they started with."
      saving={false}
      onSave={() => undefined}
      files={['SKILL.md', 'examples/deal-table.md']}
    />
  );
}

const meta = {
  title: 'Domains/Skills/Skill editor',
  parameters: {
    docs: {
      description: {
        component:
          'One editor for saved and new skills. Creating a skill makes the name editable, offers Write or Upload a SKILL.md, and says Create in the save bar. Editing keeps the name fixed and says Save.',
      },
    },
  },
  decorators: [Story => <div className="mx-auto max-w-2xl p-6">{Story()}</div>],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const Creating: Story = { render: () => <Create /> };
export const Editing: Story = { render: () => <Edit /> };
