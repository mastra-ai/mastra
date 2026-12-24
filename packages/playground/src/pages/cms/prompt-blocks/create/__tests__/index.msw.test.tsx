import { EditorView } from '@codemirror/view';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import CmsPromptBlocksCreatePage from '../index';
import { createdBlock } from './fixtures/prompt-block-create';
import { TestLinkProvider } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

const navigate = vi.fn<(path: string) => void>();
let createBodies: unknown[] = [];

const renderPage = () =>
  renderWithProviders(
    <TestLinkProvider navigate={navigate}>
      <Routes>
        <Route path="/cms/prompt-blocks/create" element={<CmsPromptBlocksCreatePage />} />
      </Routes>
    </TestLinkProvider>,
    { router: { initialEntries: ['/cms/prompt-blocks/create'] } },
  );

/** Types into the content editor through CodeMirror, as a keystroke would. */
const typeContent = (container: HTMLElement, text: string) => {
  const editor = container.querySelector<HTMLElement>('.cm-content');
  const view = editor ? EditorView.findFromDOM(editor) : null;
  if (!view) throw new Error('No content editor on the page');
  view.dispatch({ changes: { from: 0, insert: text } });
};

const fillForm = async (container: HTMLElement) => {
  fireEvent.change(await screen.findByRole('textbox', { name: /^Name/ }), { target: { value: 'Greeting' } });
  typeContent(container, 'Say hello.');
};

beforeEach(() => {
  navigate.mockClear();
  createBodies = [];
});

describe('CMS prompt block create page', () => {
  describe('when the server creates the block', () => {
    it('sends the form and opens the new block', async () => {
      server.use(
        http.post(`${TEST_BASE_URL}/api/stored/prompt-blocks`, async ({ request }) => {
          createBodies.push(await request.json());
          return HttpResponse.json(createdBlock);
        }),
      );
      const { container } = renderPage();

      await fillForm(container);
      fireEvent.click(screen.getByRole('button', { name: 'Create prompt block' }));

      await waitFor(() => expect(navigate).toHaveBeenCalledWith('/cms/prompt-blocks/greeting'));
      expect(createBodies).toEqual([expect.objectContaining({ name: 'Greeting', content: 'Say hello.' })]);
    });
  });

  describe('when the server refuses it', () => {
    it('keeps the form', async () => {
      server.use(
        http.post(`${TEST_BASE_URL}/api/stored/prompt-blocks`, async ({ request }) => {
          createBodies.push(await request.json());
          return HttpResponse.json({ error: 'Name taken' }, { status: 409 });
        }),
      );
      const { container } = renderPage();

      await fillForm(container);
      const create = screen.getByRole('button', { name: 'Create prompt block' });
      fireEvent.click(create);

      await waitFor(() => expect(createBodies).toHaveLength(1));
      await waitFor(() => expect(create.hasAttribute('disabled')).toBe(false));
      expect(navigate).not.toHaveBeenCalled();
      expect(screen.getByRole<HTMLInputElement>('textbox', { name: /^Name/ }).value).toBe('Greeting');
    });
  });

  describe('when a required field is empty', () => {
    it('sends nothing', async () => {
      const onCreate = vi.fn();
      server.use(
        http.post(`${TEST_BASE_URL}/api/stored/prompt-blocks`, () => {
          onCreate();
          return HttpResponse.json(createdBlock);
        }),
      );
      renderPage();

      fireEvent.click(await screen.findByRole('button', { name: 'Create prompt block' }));

      expect(await screen.findByText('Name is required')).not.toBeNull();
      expect(onCreate).not.toHaveBeenCalled();
    });
  });
});
