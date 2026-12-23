import '@/test/inert-resize-observer';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { WorkspaceBrowser } from '../workspace-browser';
import type { WorkspaceBrowserProps } from '../workspace-browser';
import {
  WORKSPACE_ID,
  WORKSPACE_URL,
  listHandler,
  noSkillsShMatch,
  rootListing,
  skillsShHandlers,
  skillsShSearchResponse,
} from './fixtures/workspace';
import { server } from '@/test/msw-server';
import { renderWithProviders } from '@/test/render';

type AddSkill = NonNullable<WorkspaceBrowserProps['addSkill']>;

const installed = () => vi.fn<AddSkill['onInstall']>().mockResolvedValue(undefined);

const renderBrowser = (addSkill: AddSkill) =>
  renderWithProviders(<WorkspaceBrowser workspaceId={WORKSPACE_ID} onActiveFileChange={vi.fn()} addSkill={addSkill} />);

/** Opens the Add skill dialog from the aside header, as a user does. */
const openDialog = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'Add skill' }));
  return screen.findByRole('dialog', { name: 'Add Skill' });
};

/** Records each skills.sh search and answers it with `response`. */
const spySkillsShSearches = (response = skillsShSearchResponse) => {
  const queries: (string | null)[] = [];
  server.use(
    http.get(`${WORKSPACE_URL}/skills-sh/search`, ({ request }) => {
      queries.push(new URL(request.url).searchParams.get('q'));
      return HttpResponse.json(response);
    }),
  );
  return queries;
};

describe('Add skill dialog', () => {
  describe('when it opens', () => {
    it('lists the popular skills and asks for a skill to preview', async () => {
      server.use(listHandler({ '.': rootListing }), ...skillsShHandlers);
      renderBrowser({ onInstall: installed() });

      const dialog = await openDialog();

      expect(within(dialog).getByText('Popular Skills')).toBeTruthy();
      expect(await within(dialog).findByRole('button', { name: /pdf/ })).toBeTruthy();
      expect(within(dialog).getByText('42')).toBeTruthy();
      expect(within(dialog).getByText('Select a skill to preview')).toBeTruthy();
    });
  });

  describe('when the popular skills fail to load', () => {
    it('says no skills are available', async () => {
      server.use(
        listHandler({ '.': rootListing }),
        http.get(`${WORKSPACE_URL}/skills-sh/popular`, () => HttpResponse.json({ error: 'down' }, { status: 400 })),
      );
      renderBrowser({ onInstall: installed() });

      const dialog = await openDialog();

      expect(await within(dialog).findByText('No skills available')).toBeTruthy();
    });
  });

  describe('when the user types a query', () => {
    it('searches skills.sh once the query has two characters and lists the results', async () => {
      server.use(listHandler({ '.': rootListing }), ...skillsShHandlers);
      const queries = spySkillsShSearches();
      renderBrowser({ onInstall: installed() });
      const dialog = await openDialog();
      const search = within(dialog).getByRole('searchbox', { name: 'Search skills' });

      fireEvent.change(search, { target: { value: 'r' } });
      await new Promise(resolve => setTimeout(resolve, 400));
      expect(queries).toEqual([]);
      expect(within(dialog).getByText('Popular Skills')).toBeTruthy();

      fireEvent.change(search, { target: { value: 'review' } });

      expect(await within(dialog).findByRole('button', { name: /code-review/ })).toBeTruthy();
      expect(within(dialog).getByText('Search Results')).toBeTruthy();
      expect(within(dialog).queryByRole('button', { name: /pdf/ })).toBeNull();
      expect(queries).toEqual(['review']);
    });

    it('says when no skill matches', async () => {
      server.use(listHandler({ '.': rootListing }), ...skillsShHandlers);
      spySkillsShSearches(noSkillsShMatch);
      renderBrowser({ onInstall: installed() });
      const dialog = await openDialog();

      fireEvent.change(within(dialog).getByRole('searchbox', { name: 'Search skills' }), {
        target: { value: 'zzz' },
      });

      expect(await within(dialog).findByText('No skills found')).toBeTruthy();
    });
  });

  describe('when a skill is picked', () => {
    it('previews its SKILL.md and links to its repository', async () => {
      server.use(listHandler({ '.': rootListing }), ...skillsShHandlers);
      renderBrowser({ onInstall: installed() });
      const dialog = await openDialog();

      fireEvent.click(await within(dialog).findByRole('button', { name: /pdf/ }));

      expect(await within(dialog).findByRole('heading', { name: 'PDF skill' })).toBeTruthy();
      expect(within(dialog).getByText('42 installs')).toBeTruthy();
      expect(within(dialog).getByTitle('View on GitHub').getAttribute('href')).toBe('https://github.com/acme/skills');
    });

    it('links to skills.sh when its SKILL.md cannot be read', async () => {
      server.use(listHandler({ '.': rootListing }), ...skillsShHandlers);
      server.use(
        http.get(`${WORKSPACE_URL}/skills-sh/preview`, () => HttpResponse.json({ error: 'missing' }, { status: 404 })),
      );
      renderBrowser({ onInstall: installed() });
      const dialog = await openDialog();

      fireEvent.click(await within(dialog).findByRole('button', { name: /pdf/ }));

      expect(await within(dialog).findByText('Preview unavailable')).toBeTruthy();
      expect(
        within(dialog)
          .getByRole('link', { name: /View on skills.sh/ })
          .getAttribute('href'),
      ).toBe('https://skills.sh/acme/skills/pdf');
    });
  });

  describe('when the picked skill is already installed', () => {
    it('marks it installed and does not offer to install it again', async () => {
      server.use(listHandler({ '.': rootListing }), ...skillsShHandlers);
      const onInstall = installed();
      renderBrowser({ onInstall, installedSkillIds: ['acme/skills/pdf'] });
      const dialog = await openDialog();

      const skill = await within(dialog).findByRole('button', { name: /pdf/ });
      expect(within(skill).getByText('Installed')).toBeTruthy();
      fireEvent.click(skill);

      const install = within(dialog).getByTestId('install-skill-button');
      expect(install.textContent).toBe('Already installed');
      expect(install.hasAttribute('disabled')).toBe(true);
    });

    it('matches a skill installed without a source by its name', async () => {
      server.use(listHandler({ '.': rootListing }), ...skillsShHandlers);
      renderBrowser({ onInstall: installed(), installedSkillNames: ['pdf'] });
      const dialog = await openDialog();

      fireEvent.click(await within(dialog).findByRole('button', { name: /pdf/ }));

      expect(within(dialog).getByTestId('install-skill-button').textContent).toBe('Already installed');
    });
  });

  describe('when the workspace has several writable mounts', () => {
    const writableMounts = [
      { path: '/data', displayName: 'Data bucket' },
      { path: '/scratch', provider: 'local' },
    ];

    it('installs to the first mount unless the user picks another', async () => {
      server.use(listHandler({ '.': rootListing }), ...skillsShHandlers);
      const onInstall = installed();
      renderBrowser({ onInstall, writableMounts });
      const dialog = await openDialog();

      fireEvent.click(await within(dialog).findByRole('button', { name: /pdf/ }));
      expect(within(dialog).getByText('Install to')).toBeTruthy();
      fireEvent.click(within(dialog).getByTestId('install-skill-button'));

      await waitFor(() =>
        expect(onInstall).toHaveBeenCalledWith({ repository: 'acme/skills', skillName: 'pdf', mount: '/data' }),
      );
    });

    it('says which mount holds an installed skill', async () => {
      server.use(listHandler({ '.': rootListing }), ...skillsShHandlers);
      renderBrowser({
        onInstall: installed(),
        writableMounts,
        installedSkillNames: ['pdf'],
        installedSkillPaths: { pdf: '/scratch/.agents/skills/pdf' },
      });
      const dialog = await openDialog();

      fireEvent.click(await within(dialog).findByRole('button', { name: /pdf/ }));

      expect(within(dialog).getByText('Installed at /scratch')).toBeTruthy();
    });
  });

  describe('when the install fails', () => {
    it('keeps the dialog open so the user can retry', async () => {
      server.use(listHandler({ '.': rootListing }), ...skillsShHandlers);
      const onInstall = vi.fn<AddSkill['onInstall']>().mockRejectedValue(new Error('rate limited'));
      renderBrowser({ onInstall });
      const dialog = await openDialog();

      fireEvent.click(await within(dialog).findByRole('button', { name: /pdf/ }));
      fireEvent.click(within(dialog).getByTestId('install-skill-button'));

      await waitFor(() => expect(onInstall).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(within(dialog).getByTestId('install-skill-button').getAttribute('aria-disabled')).toBeNull(),
      );
      expect(screen.getByRole('dialog', { name: 'Add Skill' })).toBe(dialog);
    });
  });
});
