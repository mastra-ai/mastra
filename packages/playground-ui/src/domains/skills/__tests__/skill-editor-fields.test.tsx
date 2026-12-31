// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SkillEditorFields } from '../skill-editor-fields';

afterEach(cleanup);

describe('SkillEditorFields', () => {
  it('shows the name with its problem when the host edits it', () => {
    render(
      <SkillEditorFields
        name={{ value: 'Bad Name', onChange: vi.fn(), problem: 'Use lowercase letters.' }}
        description="When to use it"
        onDescriptionChange={vi.fn()}
        instructions=""
        onInstructionsChange={vi.fn()}
      />,
    );
    expect(screen.getByText('Use lowercase letters.')).toBeTruthy();
    expect(screen.getByText('When to use it')).toBeTruthy();
  });

  it('renders instructions as markdown when read only', () => {
    render(
      <SkillEditorFields
        readOnly
        description=""
        onDescriptionChange={vi.fn()}
        instructions="Run **tests** first"
        onInstructionsChange={vi.fn()}
      />,
    );
    expect(screen.getByText('tests').tagName).toBe('STRONG');
    expect(screen.queryByText('Name')).toBeNull();
  });

  it('joins the wrapped lines of a SKILL.md when read only', () => {
    render(
      <SkillEditorFields
        readOnly
        description=""
        onDescriptionChange={vi.fn()}
        instructions={'Read the whole diff before\nwriting a comment.'}
        onInstructionsChange={vi.fn()}
      />,
    );
    expect(screen.getByText(/Read the whole diff/).querySelector('br')).toBeNull();
  });
});
