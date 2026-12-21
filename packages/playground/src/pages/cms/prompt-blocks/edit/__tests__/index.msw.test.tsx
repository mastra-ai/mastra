import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { Route, Routes, useLocation } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import CmsPromptBlocksEditPage from '../index';
import {
  activated,
  cmsPackages,
  deleted,
  storedAgents,
  toneBlock,
  tonePublishedAtV2,
  toneV1,
  toneV2,
  toneVersions,
  toneVersionsAfterSave,
} from './fixtures/prompt-block-edit';
import { TestLinkProvider } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

const BLOCK_URL = `${TEST_BASE_URL}/api/stored/prompt-blocks/tone`;
// A failed read is retried by the client with backoff before it surfaces.
const AFTER_RETRIES = { timeout: 5000 };

const navigate = vi.fn<(path: string) => void>();
let patchBodies: unknown[] = [];
let versionListUrls: URL[] = [];
let activatedVersions: string[] = [];
let deletes = 0;
// The server makes a new version once a save lands.
let saved = false;

const gate = () => {
  let open: () => void = () => {};
  const opened = new Promise<void>(resolve => {
    open = resolve;
  });
  return { opened, open };
};

const stubTonePage = () => {
  server.use(
    http.get(`${TEST_BASE_URL}/api/system/packages`, () => HttpResponse.json(cmsPackages)),
    http.get(BLOCK_URL, () => HttpResponse.json(toneBlock)),
    http.patch(BLOCK_URL, async ({ request }) => {
      patchBodies.push(await request.json());
      saved = true;
      return HttpResponse.json(toneBlock);
    }),
    http.delete(BLOCK_URL, () => {
      deletes += 1;
      return HttpResponse.json(deleted);
    }),
    http.get(`${BLOCK_URL}/versions`, ({ request }) => {
      versionListUrls.push(new URL(request.url));
      return HttpResponse.json(saved ? toneVersionsAfterSave : toneVersions);
    }),
    http.get(`${BLOCK_URL}/versions/:versionId`, ({ params }) =>
      HttpResponse.json(params.versionId === toneV1.id ? toneV1 : toneV2),
    ),
    http.post(`${BLOCK_URL}/versions/:versionId/activate`, ({ params }) => {
      const versionId = String(params.versionId);
      activatedVersions.push(versionId);
      return HttpResponse.json(activated(versionId));
    }),
    http.get(`${TEST_BASE_URL}/api/stored/agents`, () => HttpResponse.json(storedAgents)),
  );
};

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

const renderPage = (initialEntry = '/cms/prompt-blocks/tone') =>
  renderWithProviders(
    <TestLinkProvider navigate={navigate}>
      <Routes>
        <Route path="/cms/prompt-blocks/:promptBlockId" element={<CmsPromptBlocksEditPage />} />
      </Routes>
      <LocationProbe />
    </TestLinkProvider>,
    { router: { initialEntries: [initialEntry] } },
  );

const descriptionField = () => screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Description' });
const nameField = () => screen.findByRole<HTMLInputElement>('textbox', { name: /^Name/ });
/** The version menu once the versions have loaded: it shows disabled while they or the block load. */
const versionMenu = () =>
  waitFor(() => {
    const menu = screen.getByRole('combobox', { name: 'Version' });
    expect(menu.hasAttribute('disabled')).toBe(false);
    return menu;
  });

beforeEach(() => {
  navigate.mockClear();
  patchBodies = [];
  versionListUrls = [];
  activatedVersions = [];
  deletes = 0;
  saved = false;
});

describe('CMS prompt block edit page', () => {
  describe('the version menu', () => {
    it('lists the versions newest first and marks the published and the draft one', async () => {
      stubTonePage();
      renderPage();

      fireEvent.click(await versionMenu());

      const options = await screen.findAllByRole('option');
      expect(options.map(option => option.textContent)).toEqual([
        'Latest',
        expect.stringMatching(/^v2.*Draft$/),
        expect.stringMatching(/^v1.*Published$/),
      ]);
    });

    it('says the versions are unavailable when they fail to load', async () => {
      stubTonePage();
      server.use(http.get(`${BLOCK_URL}/versions`, () => HttpResponse.json({ error: 'boom' }, { status: 500 })));
      renderPage();

      expect(await screen.findByText('Versions unavailable', {}, AFTER_RETRIES)).not.toBeNull();
      expect(screen.getByRole('combobox', { name: 'Version' }).hasAttribute('disabled')).toBe(true);
    });
  });

  describe('when a previous version is picked', () => {
    it('shows that version and says it is a previous one', async () => {
      stubTonePage();
      renderPage('/cms/prompt-blocks/tone?versionId=tone-v1');

      expect(await screen.findByText('This is a previous version')).not.toBeNull();
      expect((await descriptionField()).value).toBe('How we used to sound');
    });

    it('shows that the version is loading until it arrives', async () => {
      const version = gate();
      stubTonePage();
      server.use(
        http.get(`${BLOCK_URL}/versions/:versionId`, async () => {
          await version.opened;
          return HttpResponse.json(toneV1);
        }),
      );
      renderPage('/cms/prompt-blocks/tone?versionId=tone-v1');

      expect(await screen.findByRole('status', { name: 'Loading content' })).not.toBeNull();
      expect(screen.queryByRole('textbox', { name: 'Description' })).toBeNull();

      version.open();

      expect((await descriptionField()).value).toBe('How we used to sound');
      expect(screen.queryByRole('status', { name: 'Loading content' })).toBeNull();
    });

    it('says the version failed to load and offers the latest one', async () => {
      stubTonePage();
      server.use(
        http.get(`${BLOCK_URL}/versions/:versionId`, () => HttpResponse.json({ error: 'boom' }, { status: 500 })),
      );
      renderPage('/cms/prompt-blocks/tone?versionId=tone-v1');

      expect(await screen.findByRole('heading', { name: "Couldn't load this version" }, AFTER_RETRIES)).not.toBeNull();
      fireEvent.click(await screen.findByRole('button', { name: 'View latest version' }));

      await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/cms/prompt-blocks/tone'));
      expect((await descriptionField()).value).toBe('How we sound');
    });

    it('waits for the newest version before calling the picked one previous', async () => {
      const versions = gate();
      stubTonePage();
      server.use(
        http.get(`${BLOCK_URL}/versions`, async () => {
          await versions.opened;
          return HttpResponse.json(toneVersions);
        }),
      );
      renderPage('/cms/prompt-blocks/tone?versionId=tone-v2');

      expect((await descriptionField()).value).toBe('How we sound');
      expect(screen.queryByText('This is a previous version')).toBeNull();

      versions.open();

      // The version menu shows once the versions arrive: tone-v2 is the newest, so it never was a previous one.
      await versionMenu();
      expect(screen.queryByText('This is a previous version')).toBeNull();
    });

    it('publishes that version and goes back to the list', async () => {
      stubTonePage();
      server.use(http.get(BLOCK_URL, () => HttpResponse.json(tonePublishedAtV2)));
      renderPage('/cms/prompt-blocks/tone?versionId=tone-v1');

      fireEvent.click(await screen.findByRole('button', { name: 'Publish this version' }));

      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/prompt-blocks'));
      expect(activatedVersions).toEqual(['tone-v1']);
    });
  });

  describe('saving the edits', () => {
    it('saves them as a draft', async () => {
      stubTonePage();
      renderPage();

      fireEvent.change(await nameField(), { target: { value: 'Voice' } });
      const save = screen.getByRole('button', { name: 'Save' });
      fireEvent.click(save);

      await waitFor(() => expect(patchBodies).toEqual([expect.objectContaining({ name: 'Voice' })]));
      await waitFor(() => expect(save.hasAttribute('disabled')).toBe(true));
      expect(activatedVersions).toEqual([]);
    });

    it('publishes the version the save makes and goes back to the list', async () => {
      stubTonePage();
      renderPage();

      fireEvent.change(await nameField(), { target: { value: 'Voice' } });
      fireEvent.click(screen.getByRole('button', { name: 'Publish' }));

      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/prompt-blocks'));
      expect(patchBodies).toEqual([expect.objectContaining({ name: 'Voice' })]);
      expect(versionListUrls.some(url => url.searchParams.get('perPage') === '1')).toBe(true);
      expect(activatedVersions).toEqual(['tone-v3']);
    });
  });

  describe('when the person comes back after the draft changed in another tab', () => {
    it('shows the newer draft in the fields they did not change, and keeps what they typed', async () => {
      stubTonePage();
      let changedElsewhere = false;
      server.use(
        http.get(BLOCK_URL, () =>
          HttpResponse.json(changedElsewhere ? { ...toneBlock, name: 'Voice', content: 'Be brief.' } : toneBlock),
        ),
      );
      renderPage();
      fireEvent.change(await descriptionField(), { target: { value: 'How I want us to sound' } });

      changedElsewhere = true;
      fireEvent(window, new Event('visibilitychange'));

      await waitFor(async () => expect((await nameField()).value).toBe('Voice'));
      expect((await descriptionField()).value).toBe('How I want us to sound');
      expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(false);
    });
  });

  describe('the agents that use it', () => {
    it('lists only the agents whose instructions reference the block', async () => {
      stubTonePage();
      renderPage();

      fireEvent.click(await screen.findByRole('button', { name: 'Triage bot' }));

      expect(navigate).toHaveBeenCalledWith('/agents/triage');
      expect(screen.queryByRole('button', { name: 'Billing bot' })).toBeNull();
    });

    it('finds the agents past the first page, and shows them loading until the last page arrives', async () => {
      stubTonePage();
      const lastPage = gate();
      const lastPageAsked = gate();
      const [triage, billing] = storedAgents.agents;
      server.use(
        http.get(`${TEST_BASE_URL}/api/stored/agents`, async ({ request }) => {
          if (new URL(request.url).searchParams.get('page') !== '1') {
            return HttpResponse.json({ ...storedAgents, agents: billing ? [billing] : [], hasMore: true });
          }
          lastPageAsked.open();
          await lastPage.opened;
          return HttpResponse.json({ ...storedAgents, agents: triage ? [triage] : [], page: 1, hasMore: false });
        }),
      );
      renderPage();

      // The first page has arrived and the last one is on its way.
      await lastPageAsked.opened;
      expect(await screen.findByRole('status', { name: 'Loading agents' })).not.toBeNull();
      expect(screen.queryByText('Not referenced by any agents yet.')).toBeNull();
      lastPage.open();

      expect(await screen.findByRole('button', { name: 'Triage bot' })).not.toBeNull();
    });

    it('says when no agent uses the block', async () => {
      stubTonePage();
      server.use(
        http.get(`${TEST_BASE_URL}/api/stored/agents`, () =>
          HttpResponse.json({ ...storedAgents, agents: storedAgents.agents.slice(1), total: 1 }),
        ),
      );
      renderPage();

      expect(await screen.findByText('Not referenced by any agents yet.')).not.toBeNull();
    });

    it('says the agents are unavailable when they fail to load', async () => {
      stubTonePage();
      server.use(
        http.get(`${TEST_BASE_URL}/api/stored/agents`, () => HttpResponse.json({ error: 'boom' }, { status: 500 })),
      );
      renderPage();

      expect(
        await screen.findByText("Couldn't load the agents that use this block.", {}, AFTER_RETRIES),
      ).not.toBeNull();
      expect(screen.queryByText('Not referenced by any agents yet.')).toBeNull();
    });
  });

  describe('deleting it', () => {
    it('deletes the block and goes back to the list', async () => {
      stubTonePage();
      renderPage();

      fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
      const dialog = await screen.findByRole('alertdialog');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Delete prompt block' }));

      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/prompt-blocks'));
      expect(deletes).toBe(1);
    });

    it('keeps the dialog open and stays on the page when the server refuses', async () => {
      let attempts = 0;
      stubTonePage();
      server.use(
        http.delete(BLOCK_URL, () => {
          attempts += 1;
          return HttpResponse.json({ error: 'Prompt block is in use' }, { status: 409 });
        }),
      );
      renderPage();

      fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
      const dialog = await screen.findByRole('alertdialog');
      const confirm = within(dialog).getByRole('button', { name: 'Delete prompt block' });
      fireEvent.click(confirm);

      await waitFor(() => expect(attempts).toBe(1));
      await waitFor(() => expect(confirm.getAttribute('aria-busy')).toBeNull());
      expect(screen.getByRole('alertdialog')).not.toBeNull();
      expect(navigate).not.toHaveBeenCalled();
    });
  });

  describe('one write at a time', () => {
    it('holds off publishing the edits while a version is being published', async () => {
      const activation = gate();
      stubTonePage();
      server.use(
        http.get(BLOCK_URL, () => HttpResponse.json(tonePublishedAtV2)),
        http.post(`${BLOCK_URL}/versions/:versionId/activate`, async ({ params }) => {
          await activation.opened;
          activatedVersions.push(String(params.versionId));
          return HttpResponse.json(activated(String(params.versionId)));
        }),
      );
      renderPage('/cms/prompt-blocks/tone?versionId=tone-v1');

      fireEvent.change(await nameField(), { target: { value: 'Voice' } });
      const publish = screen.getByRole<HTMLButtonElement>('button', { name: 'Publish' });
      expect(publish.disabled).toBe(false);
      fireEvent.click(await screen.findByRole('button', { name: 'Publish this version' }));

      await waitFor(() => expect(publish.disabled).toBe(true));
      activation.open();

      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/prompt-blocks'));
      expect(activatedVersions).toEqual(['tone-v1']);
      expect(patchBodies).toEqual([]);
    });

    it('holds off a second write after switching versions during a save', async () => {
      const save = gate();
      stubTonePage();
      server.use(
        http.get(BLOCK_URL, () => HttpResponse.json(tonePublishedAtV2)),
        http.patch(BLOCK_URL, async ({ request }) => {
          await save.opened;
          patchBodies.push(await request.json());
          saved = true;
          return HttpResponse.json(tonePublishedAtV2);
        }),
      );
      renderPage();

      fireEvent.change(await nameField(), { target: { value: 'Voice' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      fireEvent.click(await versionMenu());
      fireEvent.click(await screen.findByRole('option', { name: /^v1/ }));

      const publishVersion = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Publish this version' });
      expect((await descriptionField()).value).toBe('How we used to sound');
      fireEvent.change(await nameField(), { target: { value: 'Voice again' } });
      expect(publishVersion().disabled).toBe(true);
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true);

      save.open();

      await waitFor(() => expect(publishVersion().disabled).toBe(false));
      expect(patchBodies).toEqual([expect.objectContaining({ name: 'Voice' })]);
    });
  });

  describe('while the block loads', () => {
    it('shows the editor and its header in their loading shape until the block arrives', async () => {
      const block = gate();
      stubTonePage();
      server.use(
        http.get(BLOCK_URL, async () => {
          await block.opened;
          return HttpResponse.json(toneBlock);
        }),
      );
      renderPage();

      expect(await screen.findByRole('status', { name: 'Loading details' })).not.toBeNull();
      expect(screen.getByRole('status', { name: 'Loading variables' })).not.toBeNull();
      expect(screen.getByRole('status', { name: 'Loading content' })).not.toBeNull();
      expect(screen.getByRole('status', { name: 'Loading actions' })).not.toBeNull();
      expect(screen.getByRole('combobox', { name: 'Version' }).hasAttribute('disabled')).toBe(true);

      block.open();

      expect((await nameField()).value).toBe('Tone');
      expect(screen.queryByRole('status', { name: 'Loading details' })).toBeNull();
    });
  });

  describe('when the versions fail to load', () => {
    it('still offers to publish the draft', async () => {
      stubTonePage();
      server.use(http.get(`${BLOCK_URL}/versions`, () => HttpResponse.json({ error: 'boom' }, { status: 500 })));
      renderPage();

      expect(await screen.findByText('Versions unavailable', {}, AFTER_RETRIES)).not.toBeNull();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Publish' }).disabled).toBe(false);
    });
  });

  describe('when the block cannot be shown', () => {
    it('says it was not found when the server has no such block', async () => {
      stubTonePage();
      server.use(http.get(BLOCK_URL, () => HttpResponse.json({ error: 'Not found' }, { status: 404 })));
      renderPage();

      expect(await screen.findByRole('heading', { name: 'Prompt block not found' }, AFTER_RETRIES)).not.toBeNull();
    });

    it('says it failed to load when the server errors', async () => {
      stubTonePage();
      server.use(http.get(BLOCK_URL, () => HttpResponse.json({ error: 'boom' }, { status: 500 })));
      renderPage();

      expect(
        await screen.findByRole('heading', { name: "Couldn't load this prompt block" }, AFTER_RETRIES),
      ).not.toBeNull();
      expect(screen.queryByRole('heading', { name: 'Prompt block not found' })).toBeNull();
    });
  });
});
