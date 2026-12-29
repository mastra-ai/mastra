// @vitest-environment jsdom
import type { SkillsShSkill } from '@mastra/react/hooks/workspace';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { WorkspaceAddSkill } from '../workspace-add-skill';
import type { WorkspaceAddSkillProps } from '../workspace-add-skill';
import { useWorkspaceAddSkillContext } from '../workspace-add-skill-context';
import { WorkspaceAddSkillList } from '../workspace-add-skill-list';
import { WorkspaceAddSkillPreview } from '../workspace-add-skill-preview';
import { WorkspaceAddSkillPreviewUnavailable } from '../workspace-add-skill-preview-unavailable';
import { TooltipProvider } from '@/ds/components/Tooltip';
import { recordRequests } from '@/test/record-requests';

const pdf: SkillsShSkill = { id: 'acme/skills/pdf', name: 'pdf', installs: 42, topSource: 'acme/skills' };
const review: SkillsShSkill = { id: 'acme/tools/review', name: 'review', installs: 7, topSource: 'acme/tools' };

/** Plays the host's preview slot: names the skill it would load. */
function HostPreview() {
  const { selectedSkill } = useWorkspaceAddSkillContext();
  return <WorkspaceAddSkillPreview content={`# ${selectedSkill?.name ?? ''} instructions`} />;
}

/** Plays the host's skills slot: popular skills, or the matches once the query searches skills.sh. */
function HostSkills() {
  const { searching } = useWorkspaceAddSkillContext();
  return <WorkspaceAddSkillList skills={searching ? [review] : [pdf, review]} />;
}

const renderDialog = (props: Partial<WorkspaceAddSkillProps> = {}) =>
  render(
    <TooltipProvider>
      <WorkspaceAddSkill
        onInstall={vi.fn().mockResolvedValue(undefined)}
        onQueryChange={vi.fn()}
        skills={<HostSkills />}
        preview={<HostPreview />}
        {...props}
      />
    </TooltipProvider>,
  );

const openDialog = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Add skill' }));
  return screen.getByRole('dialog', { name: 'Add Skill' });
};

describe('WorkspaceAddSkill', () => {
  describe('when it opens', () => {
    it('lists the skills the host gives it, without a request of its own', () => {
      const requests = recordRequests();
      renderDialog();

      const dialog = openDialog();

      expect(within(dialog).getByText('Popular Skills')).toBeTruthy();
      expect(within(dialog).getByRole('button', { name: /pdf/ })).toBeTruthy();
      expect(within(dialog).getByText('Select a skill to preview')).toBeTruthy();
      expect(requests).toEqual([]);
    });
  });

  describe('when the user types', () => {
    it('reports every change and searches once the query has two characters', () => {
      const onQueryChange = vi.fn();
      renderDialog({ onQueryChange });
      const dialog = openDialog();
      const search = within(dialog).getByRole('searchbox', { name: 'Search skills' });

      fireEvent.change(search, { target: { value: 'r' } });
      expect(within(dialog).getByText('Popular Skills')).toBeTruthy();

      fireEvent.change(search, { target: { value: 're' } });

      expect(onQueryChange.mock.calls).toEqual([['r'], ['re']]);
      expect(within(dialog).getByText('Search Results')).toBeTruthy();
      expect(within(dialog).queryByRole('button', { name: /pdf/ })).toBeNull();
    });
  });

  describe('when a skill is picked', () => {
    it('shows it above the preview the host gives and installs it from its repository', async () => {
      const onInstall = vi.fn<WorkspaceAddSkillProps['onInstall']>().mockResolvedValue(undefined);
      renderDialog({ onInstall });
      const dialog = openDialog();

      fireEvent.click(within(dialog).getByRole('button', { name: /pdf/ }));

      expect(within(dialog).getByRole('heading', { name: 'pdf instructions' })).toBeTruthy();
      expect(within(dialog).getByText('42 installs')).toBeTruthy();
      fireEvent.click(within(dialog).getByTestId('install-skill-button'));

      await waitFor(() => expect(onInstall).toHaveBeenCalledWith({ repository: 'acme/skills', skillName: 'pdf' }));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add Skill' })).toBeNull());
    });
  });

  describe('when the dialog closes', () => {
    it('starts over from the popular skills next time', () => {
      const onQueryChange = vi.fn();
      renderDialog({ onQueryChange });
      const dialog = openDialog();
      fireEvent.change(within(dialog).getByRole('searchbox', { name: 'Search skills' }), {
        target: { value: 'review' },
      });
      fireEvent.click(within(dialog).getByRole('button', { name: /review/ }));

      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      const reopened = openDialog();

      expect(within(reopened).getByRole<HTMLInputElement>('searchbox', { name: 'Search skills' }).value).toBe('');
      expect(within(reopened).getByText('Popular Skills')).toBeTruthy();
      expect(within(reopened).getByText('Select a skill to preview')).toBeTruthy();
    });
  });
});

describe('WorkspaceAddSkillList', () => {
  it('says when the registry has no skill to offer', () => {
    render(
      <WorkspaceAddSkill
        labeled
        onInstall={vi.fn()}
        onQueryChange={vi.fn()}
        skills={<WorkspaceAddSkillList skills={[]} />}
        preview={null}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Add skill' }));

    expect(screen.getByText('No skills available')).toBeTruthy();
  });
});

describe('WorkspaceAddSkillPreview', () => {
  const SKILL_MD = `---
name: code-review
description: Review a pull request before it merges.
---

# Code review

Read the whole diff before
writing a comment.
`;

  it('sets the fields of a SKILL.md apart from its body, never as a heading', () => {
    render(
      <TooltipProvider>
        <WorkspaceAddSkillPreview content={SKILL_MD} />
      </TooltipProvider>,
    );

    expect(screen.getAllByRole('heading').map(heading => heading.textContent)).toEqual(['Code review']);
    expect(screen.getByTestId('workspace-frontmatter').textContent).toContain('name: code-review');
  });

  it('reads a paragraph wrapped in the file as one line', () => {
    render(
      <TooltipProvider>
        <WorkspaceAddSkillPreview content={SKILL_MD} />
      </TooltipProvider>,
    );

    expect(screen.getByText(/Read the whole diff/).querySelector('br')).toBeNull();
  });
});

describe('WorkspaceAddSkillPreviewUnavailable', () => {
  it('links to the picked skill on skills.sh', () => {
    renderDialog({ preview: <WorkspaceAddSkillPreviewUnavailable /> });
    const dialog = openDialog();

    fireEvent.click(within(dialog).getByRole('button', { name: /pdf/ }));

    expect(within(dialog).getByText('Preview unavailable')).toBeTruthy();
    expect(
      within(dialog)
        .getByRole('link', { name: /View on skills.sh/ })
        .getAttribute('href'),
    ).toBe('https://skills.sh/acme/skills/pdf');
  });
});
