// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { SkillSimpleForm } from '../skill-simple-form';

const skill = {
  name: 'release-notes',
  description: 'Draft release notes from merged PRs',
  instructions: '# Release notes\n\nGroup merged PRs by package.',
};

function EditableForm({
  readOnly,
  nameReadOnly,
  files,
}: {
  readOnly?: boolean;
  nameReadOnly?: boolean;
  files?: string[];
}) {
  const [name, setName] = useState(skill.name);
  const [description, setDescription] = useState(skill.description);
  const [instructions, setInstructions] = useState(skill.instructions);
  return (
    <>
      <SkillSimpleForm
        name={name}
        onNameChange={setName}
        description={description}
        onDescriptionChange={setDescription}
        instructions={instructions}
        onInstructionsChange={setInstructions}
        readOnly={readOnly}
        nameReadOnly={nameReadOnly}
        files={files}
      />
      <output data-testid="current-name">{name}</output>
      <output data-testid="current-instructions">{instructions}</output>
    </>
  );
}

describe('SkillSimpleForm', () => {
  afterEach(cleanup);

  describe('when the skill is editable', () => {
    it('edits the instructions in the labelled markdown editor, reading as formatted text', () => {
      render(<EditableForm />);

      const editor = screen.getByRole('textbox', { name: 'Instructions' });
      expect(editor.textContent).toBe('Release notesGroup merged PRs by package.');
      expect(editor.getAttribute('contenteditable')).toBe('true');
    });

    it("points the instructions at one of the skill's files with @", async () => {
      const user = userEvent.setup();
      render(<EditableForm files={['SKILL.md', 'examples/table.md']} />);

      await user.click(screen.getByRole('textbox', { name: 'Instructions' }));
      await user.keyboard('{Control>}{End}{/Control} See @table');
      await user.click(await screen.findByRole('option', { name: /examples\/table\.md/ }));

      expect(screen.getByTestId('current-instructions').textContent).toBe(
        `${skill.instructions} See \`examples/table.md\``,
      );
    });

    it('reports name edits back to the owner', () => {
      render(<EditableForm />);

      fireEvent.change(screen.getByDisplayValue(skill.name), { target: { value: 'changelog' } });

      expect(screen.getByTestId('current-name').textContent).toBe('changelog');
    });
  });

  describe('when only the name is locked', () => {
    it('shows the name as text, not a field, and keeps description and instructions editable', () => {
      const { container } = render(<EditableForm nameReadOnly />);

      expect(screen.getByRole('group', { name: 'Name' }).textContent).toContain(skill.name);
      expect(screen.queryByDisplayValue(skill.name)).toBeNull();
      expect(screen.getByDisplayValue<HTMLInputElement>(skill.description).disabled).toBe(false);
      expect(container.querySelector('.cm-content')?.getAttribute('contenteditable')).toBe('true');
    });
  });

  describe('when the skill is read-only', () => {
    it('renders the instructions as formatted markdown and shows name and description as text', () => {
      const { container } = render(<EditableForm readOnly />);

      expect(screen.getByRole('heading', { name: 'Release notes' }).tagName).toBe('H1');
      expect(container.querySelector('.cm-content')).toBeNull();
      expect(screen.getByRole('group', { name: 'Name' }).textContent).toContain(skill.name);
      expect(screen.getByRole('group', { name: 'Description' }).textContent).toContain(skill.description);
      expect(screen.queryAllByRole('textbox')).toHaveLength(0);
    });
  });

  it('joins the wrapped lines of a SKILL.md when read only', () => {
    render(
      <SkillSimpleForm
        readOnly
        name="review"
        onNameChange={() => {}}
        description=""
        onDescriptionChange={() => {}}
        instructions={'Read the whole diff before\nwriting a comment.'}
        onInstructionsChange={() => {}}
      />,
    );
    expect(screen.getByText(/Read the whole diff/).querySelector('br')).toBeNull();
  });
});
