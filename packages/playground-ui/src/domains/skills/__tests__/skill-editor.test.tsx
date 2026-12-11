// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SkillEditor } from '../skill-editor';
import { NEW_SKILL, useSkillEdits } from '../use-skill-edits';
import type { SavedSkill, SkillDraft } from '../use-skill-edits';

afterEach(cleanup);

const STATUS = 'Only this Factory gets the skill.';

function NewSkill({ onCreate, onDiscard }: { onCreate: (draft: SkillDraft) => void; onDiscard?: () => void }) {
  const edits = useSkillEdits(NEW_SKILL);
  return <SkillEditor edits={edits} status={STATUS} saving={false} onCreate={onCreate} onDiscard={onDiscard} />;
}

function SavedSkillEditor({
  onSave,
  onDiscard,
  files,
}: {
  onSave: (sent: SavedSkill) => void;
  onDiscard?: () => void;
  files?: string[];
}) {
  const edits = useSkillEdits({ description: 'Lint changelogs', instructions: 'Check the headings.' });
  return (
    <SkillEditor
      edits={edits}
      status="Unsaved changes"
      saving={false}
      onSave={onSave}
      onDiscard={onDiscard}
      files={files}
    />
  );
}

const status = () => screen.getByRole('status').textContent;
const upload = (text: string) =>
  fireEvent.change(screen.getByLabelText('SKILL.md file'), {
    target: { files: [new File([text], 'SKILL.md', { type: 'text/markdown' })] },
  });

describe('SkillEditor creating a skill', () => {
  it('edits the name and says what is missing before it can be created', async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn();
    render(<NewSkill onCreate={onCreate} />);

    expect(screen.queryByRole('button', { name: 'Create' })).toBeNull();
    await user.type(screen.getByRole('textbox', { name: 'Description' }), 'Lint changelogs');
    expect(status()).toBe('Name the skill to create it.');

    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Bad_Name');
    expect(
      screen.getByText('Use up to 64 lowercase letters, digits, and single hyphens, such as release-notes.'),
    ).toBeTruthy();
    expect(status()).toBe('Fix the name to create it.');
    expect(screen.getByRole('button', { name: 'Create' })).toHaveProperty('disabled', true);

    await user.clear(screen.getByRole('textbox', { name: 'Name' }));
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'changelog-lint');
    expect(status()).toBe(STATUS);
    await user.click(screen.getByRole('button', { name: 'Create' }));
    expect(onCreate).toHaveBeenCalledWith({ name: 'changelog-lint', description: 'Lint changelogs', instructions: '' });
  });

  it('asks for a description once the name is set', async () => {
    const user = userEvent.setup();
    render(<NewSkill onCreate={vi.fn()} />);

    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'changelog-lint');
    expect(status()).toBe('Add a description to create it.');
  });

  it('discards the draft and tells the host', async () => {
    const user = userEvent.setup();
    const onDiscard = vi.fn();
    render(<NewSkill onCreate={vi.fn()} onDiscard={onDiscard} />);

    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'changelog-lint');
    await user.click(screen.getByRole('button', { name: 'Discard' }));

    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveProperty('value', '');
    expect(screen.queryByRole('status')).toBeNull();
    expect(onDiscard).toHaveBeenCalledOnce();
  });

  it('fills the fields from an uploaded SKILL.md and goes back to Write', async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn();
    render(<NewSkill onCreate={onCreate} />);

    await user.click(screen.getByRole('radio', { name: 'Upload' }));
    upload('---\nname: deal-summaries\ndescription: Deal questions\n---\nAnswer as a table.');

    await waitFor(() => expect(screen.getByDisplayValue('deal-summaries')).toBeTruthy());
    expect(screen.getByDisplayValue('Deal questions')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Create' }));
    expect(onCreate).toHaveBeenCalledWith({
      name: 'deal-summaries',
      description: 'Deal questions',
      instructions: 'Answer as a table.',
    });
  });

  it('says what is wrong with an uploaded file it cannot use', async () => {
    const user = userEvent.setup();
    render(<NewSkill onCreate={vi.fn()} />);

    await user.click(screen.getByRole('radio', { name: 'Upload' }));
    upload('---\nname: deal-summaries\n---\nAnswer as a table.');

    expect((await screen.findByRole('alert')).textContent).toContain('SKILL.md has no description');
  });
});

describe('SkillEditor editing a saved skill', () => {
  it('keeps the name fixed and offers no upload', () => {
    render(<SavedSkillEditor onSave={vi.fn()} />);

    expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull();
    expect(screen.queryByRole('radiogroup', { name: 'Start from' })).toBeNull();
  });

  it('saves the changed description and instructions', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(<SavedSkillEditor onSave={onSave} />);

    await user.type(screen.getByRole('textbox', { name: 'Description' }), ' locally');
    expect(status()).toBe('Unsaved changes');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(onSave).toHaveBeenCalledWith({
      description: 'Lint changelogs locally',
      instructions: 'Check the headings.',
    });
  });

  it("points the instructions at one of the skill's files with @", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(<SavedSkillEditor onSave={onSave} files={['SKILL.md', 'examples/table.md']} />);

    await user.click(screen.getByRole('textbox', { name: 'Instructions' }));
    await user.keyboard('{Control>}{End}{/Control} See @table');
    await user.click(await screen.findByRole('option', { name: /examples\/table\.md/ }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(onSave).toHaveBeenCalledWith({
      description: 'Lint changelogs',
      instructions: 'Check the headings. See `examples/table.md`',
    });
  });

  it('discards the edits and tells the host', async () => {
    const user = userEvent.setup();
    const onDiscard = vi.fn();
    render(<SavedSkillEditor onSave={vi.fn()} onDiscard={onDiscard} />);

    await user.type(screen.getByRole('textbox', { name: 'Description' }), ' locally');
    await user.click(screen.getByRole('button', { name: 'Discard' }));

    expect(screen.getByRole('textbox', { name: 'Description' })).toHaveProperty('value', 'Lint changelogs');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(onDiscard).toHaveBeenCalledOnce();
  });
});
