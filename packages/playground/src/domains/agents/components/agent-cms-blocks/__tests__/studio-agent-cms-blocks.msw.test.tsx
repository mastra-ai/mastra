import { EditorView } from '@codemirror/view';
import type { StoredPromptBlockResponse } from '@mastra/client-js';
import { TooltipProvider } from '@mastra/playground-ui/components/Tooltip';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  activatedVersion,
  agentsBeforeTone,
  agentsUsingTone,
  emptyStoredAgents,
  firstVersionOf,
  greetingPromptBlock,
  ordersPromptBlock,
  promptBlock,
  storedPromptBlockList,
} from '../../__tests__/fixtures/prompt-blocks';
import type { InstructionBlock, RefInstructionBlock } from '../../agent-edit-page/utils/form-validation';
import { createInstructionBlock } from '../../agent-edit-page/utils/form-validation';
import { StudioAgentCMSBlocks } from '../studio-agent-cms-blocks';
import { TestLinkProvider } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

const BLOCKS_URL = `${TEST_BASE_URL}/api/stored/prompt-blocks`;
// A failed read is retried by the client with backoff before it surfaces.
const AFTER_RETRIES = { timeout: 5000 };

const refBlock = (promptBlockId: string): RefInstructionBlock => ({
  id: `ref-${promptBlockId}`,
  type: 'prompt_block_ref',
  promptBlockId,
});

const onChange = vi.fn<(items: InstructionBlock[]) => void>();

const renderBlocks = (
  items: InstructionBlock[],
  {
    schema,
    readOnly,
  }: { schema?: { type: 'object'; properties: Record<string, { type: 'string' }> }; readOnly?: boolean } = {},
) =>
  renderWithProviders(
    <TestLinkProvider>
      <TooltipProvider>
        <StudioAgentCMSBlocks items={items} onChange={onChange} schema={schema} readOnly={readOnly} />
      </TooltipProvider>
    </TestLinkProvider>,
  );

/** The agents a reference looks up for "Used by", and the published blocks the picker loads up front. */
const stubLookups = ({ agents = emptyStoredAgents, published = storedPromptBlockList([]) } = {}) =>
  server.use(
    http.get(`${TEST_BASE_URL}/api/stored/agents`, () => HttpResponse.json(agents)),
    http.get(BLOCKS_URL, () => HttpResponse.json(published)),
  );

/**
 * Answers a new block's create and the publish that follows it, recording each request in `calls`. Pass `answerCreate`
 * to hold the create's response until the test lets it through.
 */
const stubCreateAndPublish = (
  block: StoredPromptBlockResponse,
  { calls, answerCreate }: { calls: unknown[]; answerCreate?: Promise<void> },
) => {
  const version = firstVersionOf(block);
  const versionId = version.versions[0].id;
  server.use(
    http.post(BLOCKS_URL, async ({ request }) => {
      calls.push({ create: await request.json() });
      await answerCreate;
      return HttpResponse.json(block);
    }),
    http.get(`${BLOCKS_URL}/${block.id}/versions`, () => {
      calls.push('list versions');
      return HttpResponse.json(version);
    }),
    http.post(`${BLOCKS_URL}/${block.id}/versions/${versionId}/activate`, () => {
      calls.push(`activate ${versionId}`);
      return HttpResponse.json(activatedVersion(versionId));
    }),
  );
};

const stubBlock = (block: ReturnType<typeof promptBlock>) =>
  server.use(http.get(`${BLOCKS_URL}/${block.id}`, () => HttpResponse.json(block)));

// Base UI commits a menu item only on a click preceded by a pointerdown on it.
const choose = (item: HTMLElement) => {
  fireEvent.pointerDown(item, { pointerType: 'mouse', button: 0 });
  fireEvent.click(item, { detail: 1 });
};

/** Types into a CodeMirror editor, as a keystroke would. */
const typeInto = (editor: HTMLElement, text: string) => {
  const view = EditorView.findFromDOM(editor);
  if (!view) throw new Error('Not a CodeMirror editor');
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
};

beforeEach(() => {
  onChange.mockClear();
});

describe('StudioAgentCMSBlocks', () => {
  describe('a reference to a shared prompt', () => {
    it('warns that a draft-only prompt is skipped at runtime', async () => {
      stubLookups();
      stubBlock(promptBlock({ id: 'draft-block', name: 'Draft Block', status: 'draft' }));

      renderBlocks([refBlock('draft-block')]);

      expect(await screen.findByText('Draft')).not.toBeNull();
      expect(screen.getByText('This block is skipped at runtime until it is published.')).not.toBeNull();
      expect(screen.queryByText('Unpublished edits')).toBeNull();
    });

    it('shows a published prompt without warnings', async () => {
      stubLookups();
      stubBlock(promptBlock({ id: 'live-block', name: 'Live Block', status: 'published', activeVersionId: 'v1' }));

      renderBlocks([refBlock('live-block')]);

      expect(await screen.findByText('Live Block')).not.toBeNull();
      expect(screen.queryByText('Draft')).toBeNull();
      expect(screen.queryByText('Unpublished edits')).toBeNull();
      expect(screen.queryByText(/skipped at runtime/)).toBeNull();
    });

    it('warns that runtime uses the last published version while newer edits are unpublished', async () => {
      stubLookups();
      stubBlock(
        promptBlock({
          id: 'edited-block',
          name: 'Edited Block',
          status: 'published',
          activeVersionId: 'v1',
          hasDraft: true,
        }),
      );

      renderBlocks([refBlock('edited-block')]);

      expect(await screen.findByText('Unpublished edits')).not.toBeNull();
      expect(
        screen.getByText('Runtime uses the last published version until these edits are published.'),
      ).not.toBeNull();
      expect(screen.queryByText('Draft')).toBeNull();
    });

    it('shows that the prompt is loading until it arrives', async () => {
      stubLookups();
      let release: () => void = () => {};
      const ready = new Promise<void>(resolve => {
        release = resolve;
      });
      server.use(
        http.get(`${BLOCKS_URL}/slow-block`, async () => {
          await ready;
          return HttpResponse.json(promptBlock({ id: 'slow-block', name: 'Slow Block' }));
        }),
      );

      renderBlocks([refBlock('slow-block')]);

      expect(await screen.findByRole('status', { name: 'Loading shared block' })).not.toBeNull();
      release();
      expect(await screen.findByText('Slow Block')).not.toBeNull();
      expect(screen.queryByRole('status', { name: 'Loading shared block' })).toBeNull();
    });

    it('says the prompt no longer exists', async () => {
      stubLookups();
      server.use(
        http.get(`${BLOCKS_URL}/missing-block`, () => HttpResponse.json({ error: 'Not found' }, { status: 404 })),
      );

      renderBlocks([refBlock('missing-block')]);

      expect(await screen.findByText('Shared block not found (ID: missing-block)', {}, AFTER_RETRIES)).not.toBeNull();
    });

    it('can still be removed once its prompt no longer exists', async () => {
      stubLookups();
      server.use(
        http.get(`${BLOCKS_URL}/missing-block`, () => HttpResponse.json({ error: 'Not found' }, { status: 404 })),
      );
      const kept = createInstructionBlock('Answer questions about orders.');

      renderBlocks([kept, refBlock('missing-block')]);
      fireEvent.click(await screen.findByRole('button', { name: 'Remove Block 2 from instructions' }, AFTER_RETRIES));

      expect(onChange).toHaveBeenCalledWith([kept]);
    });

    it('says the prompt failed to load', async () => {
      stubLookups();
      server.use(http.get(`${BLOCKS_URL}/broken-block`, () => HttpResponse.json({ error: 'boom' }, { status: 500 })));

      renderBlocks([refBlock('broken-block')]);

      expect(await screen.findByText("Couldn't load this shared block.", {}, AFTER_RETRIES)).not.toBeNull();
      expect(screen.queryByText(/Shared block not found/)).toBeNull();
    });

    it('saves edits to the shared prompt', async () => {
      stubLookups();
      stubBlock(promptBlock({ id: 'tone', name: 'Tone', activeVersionId: 'v1' }));
      const saved: unknown[] = [];
      server.use(
        http.patch(`${BLOCKS_URL}/tone`, async ({ request }) => {
          saved.push(await request.json());
          return HttpResponse.json(promptBlock({ id: 'tone', name: 'Tone', content: 'Be kind.' }));
        }),
      );

      renderBlocks([refBlock('tone')]);
      typeInto(await screen.findByRole('textbox', { name: 'Tone' }), 'Be kind.');

      await waitFor(() => expect(saved).toEqual([{ content: 'Be kind.' }]));
    });

    describe('when the agent has request context variables', () => {
      const schema = { type: 'object' as const, properties: { userPrompt: { type: 'string' as const } } };

      it('adds display conditions to this reference only', async () => {
        stubLookups();
        stubBlock(promptBlock({ id: 'shared-default', name: 'Shared Default', activeVersionId: 'v1' }));

        renderBlocks([refBlock('shared-default')], { schema });

        fireEvent.click(await screen.findByRole('button', { name: 'Display Conditions' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Add rule' }));

        expect(onChange).toHaveBeenCalledWith([
          {
            ...refBlock('shared-default'),
            rules: { operator: 'AND', conditions: [expect.objectContaining({ operator: 'equals' })] },
          },
        ]);
      });
    });

    describe('its actions menu', () => {
      const openMenu = async () => {
        stubLookups({ agents: agentsUsingTone });
        stubBlock(promptBlock({ id: 'tone', name: 'Tone', description: 'How we sound', activeVersionId: 'v1' }));
        renderBlocks([refBlock('tone')]);
        fireEvent.click(await screen.findByRole('button', { name: 'Open actions for Tone' }));
        return screen.findByRole('menu');
      };

      it('names the prompt, who uses it, and offers plain actions', async () => {
        const menu = await openMenu();

        expect(within(menu).getByText('How we sound')).not.toBeNull();
        expect(await within(menu).findByText('Used by Triage bot')).not.toBeNull();
        expect(within(menu).getByRole('menuitem', { name: 'Open block' })).not.toBeNull();
        expect(within(menu).getByRole('menuitem', { name: 'Copy text into instructions' })).not.toBeNull();
        expect(within(menu).getByRole('menuitem', { name: 'Remove from instructions' })).not.toBeNull();
      });

      it('names the agents that use it past the first page', async () => {
        stubLookups();
        stubBlock(promptBlock({ id: 'tone', name: 'Tone', activeVersionId: 'v1' }));
        server.use(
          http.get(`${TEST_BASE_URL}/api/stored/agents`, ({ request }) =>
            HttpResponse.json(
              new URL(request.url).searchParams.get('page') === '1'
                ? { ...agentsUsingTone, page: 1, total: 2 }
                : agentsBeforeTone,
            ),
          ),
        );
        renderBlocks([refBlock('tone')]);
        fireEvent.click(await screen.findByRole('button', { name: 'Open actions for Tone' }));

        expect(await within(await screen.findByRole('menu')).findByText('Used by Triage bot')).not.toBeNull();
      });

      it('copies the prompt text into the instructions', async () => {
        const menu = await openMenu();
        choose(within(menu).getByRole('menuitem', { name: 'Copy text into instructions' }));

        await waitFor(() =>
          expect(onChange).toHaveBeenCalledWith([
            expect.objectContaining({ type: 'prompt_block', content: 'Block content.' }),
          ]),
        );
      });
    });
  });

  describe('adding a shared prompt', () => {
    const openPicker = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Add block' }));
      choose(await screen.findByRole('menuitem', { name: 'Shared block' }));
      return screen.findByRole('dialog', { name: 'Select a shared block' });
    };

    // The picker's dialog shows each state in turn, so take it once the prompts have loaded.
    const openLoadedPicker = async () => {
      await openPicker();
      await waitFor(() => expect(screen.queryByRole('status', { name: 'Loading shared blocks' })).toBeNull());
      return screen.getByRole('dialog', { name: 'Select a shared block' });
    };

    it('shows the prompts loading until they arrive', async () => {
      let release: () => void = () => {};
      const ready = new Promise<void>(resolve => {
        release = resolve;
      });
      server.use(
        http.get(BLOCKS_URL, async () => {
          await ready;
          return HttpResponse.json(storedPromptBlockList([]));
        }),
      );
      renderBlocks([]);

      const dialog = await openPicker();

      expect(await within(dialog).findByRole('status', { name: 'Loading shared blocks' })).not.toBeNull();
      release();
      expect(await screen.findByText('No shared blocks yet')).not.toBeNull();
    });

    it('offers only published prompts, including ones with newer edits', async () => {
      const statuses: Array<string | null> = [];
      server.use(
        http.get(BLOCKS_URL, ({ request }) => {
          statuses.push(new URL(request.url).searchParams.get('status'));
          return HttpResponse.json(
            storedPromptBlockList([
              promptBlock({
                id: 'edited',
                name: 'Published With Edits',
                status: 'published',
                activeVersionId: 'v1',
                hasDraft: true,
              }),
            ]),
          );
        }),
      );
      renderBlocks([]);

      const dialog = await openLoadedPicker();

      expect(await within(dialog).findByText('Published With Edits')).not.toBeNull();
      expect(statuses).toContain('published');
    });

    it('filters the prompts by search', async () => {
      stubLookups({
        published: storedPromptBlockList([
          promptBlock({ id: 'billing', name: 'Billing tone', status: 'published', activeVersionId: 'v1' }),
          promptBlock({ id: 'support', name: 'Support tone', status: 'published', activeVersionId: 'v1' }),
        ]),
      });
      renderBlocks([]);
      const dialog = await openLoadedPicker();
      await within(dialog).findByText('Billing tone');

      const search = within(dialog).getByPlaceholderText('Search shared blocks');
      fireEvent.change(search, { target: { value: 'billing' } });

      expect(within(dialog).getByText('Billing tone')).not.toBeNull();
      expect(within(dialog).queryByText('Support tone')).toBeNull();

      fireEvent.change(search, { target: { value: 'nothing matches' } });
      expect(within(dialog).getByText('No matching shared blocks')).not.toBeNull();
    });

    it('adds a reference to the picked prompt and closes', async () => {
      stubLookups({
        published: storedPromptBlockList([
          promptBlock({ id: 'billing', name: 'Billing tone', status: 'published', activeVersionId: 'v1' }),
        ]),
      });
      renderBlocks([]);
      const dialog = await openLoadedPicker();

      fireEvent.click(await within(dialog).findByText('Billing tone'));

      expect(onChange).toHaveBeenCalledWith([
        expect.objectContaining({ type: 'prompt_block_ref', promptBlockId: 'billing' }),
      ]);
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Select a shared block' })).toBeNull());
    });

    it('says the prompts failed to load and loads them again on request', async () => {
      let failing = true;
      server.use(
        http.get(BLOCKS_URL, () =>
          failing
            ? HttpResponse.json({ error: 'boom' }, { status: 500 })
            : HttpResponse.json(
                storedPromptBlockList([
                  promptBlock({ id: 'billing', name: 'Billing tone', status: 'published', activeVersionId: 'v1' }),
                ]),
              ),
        ),
      );
      renderBlocks([]);
      await openPicker();

      expect(await screen.findByText("Couldn't load shared blocks", {}, AFTER_RETRIES)).not.toBeNull();
      failing = false;
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

      expect(await screen.findByText('Billing tone')).not.toBeNull();
    });

    it('starts again from the first page when reopened after a page failed to load', async () => {
      server.use(
        http.get(BLOCKS_URL, ({ request }) =>
          new URL(request.url).searchParams.get('page') === '0'
            ? HttpResponse.json({
                ...storedPromptBlockList([
                  promptBlock({ id: 'billing', name: 'Billing tone', status: 'published', activeVersionId: 'v1' }),
                ]),
                hasMore: true,
              })
            : HttpResponse.json({ error: 'boom' }, { status: 500 }),
        ),
      );
      renderBlocks([]);
      const dialog = await openLoadedPicker();
      fireEvent.click(await within(dialog).findByRole('button', { name: 'Next' }));
      expect(await screen.findByText("Couldn't load shared blocks", {}, AFTER_RETRIES)).not.toBeNull();

      fireEvent.keyDown(screen.getByRole('dialog', { name: 'Select a shared block' }), { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Select a shared block' })).toBeNull());
      const reopened = await openLoadedPicker();

      expect(await within(reopened).findByText('Billing tone')).not.toBeNull();
      expect(within(reopened).queryByText("Couldn't load shared blocks")).toBeNull();
    });
  });

  describe('when the agent is read-only', () => {
    it('offers nothing that changes the blocks', async () => {
      stubLookups();
      stubBlock(
        promptBlock({ id: 'shared-default', name: 'Shared Default', status: 'published', activeVersionId: 'v1' }),
      );
      renderBlocks([createInstructionBlock('Answer questions about orders.'), refBlock('shared-default')], {
        readOnly: true,
      });

      expect(await screen.findByRole('textbox', { name: 'Block 1' })).not.toBeNull();
      expect(screen.queryByRole('button', { name: 'Add block' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Actions for Block 1' })).toBeNull();
      const sharedPrompt = await screen.findByRole('textbox', { name: 'Shared Default' });
      expect(sharedPrompt.getAttribute('contenteditable')).toBe('false');
      expect(screen.queryByRole('button', { name: 'Actions for Block 2' })).toBeNull();
    });
  });

  describe('creating the first shared block from the picker', () => {
    const createGreeting = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add block' }));
      choose(await screen.findByRole('menuitem', { name: 'Shared block' }));
      fireEvent.click(await screen.findByRole('button', { name: 'New shared block' }));
      const form = await screen.findByRole('dialog', { name: 'New shared block' });
      fireEvent.change(within(form).getByRole('textbox', { name: 'Name' }), { target: { value: 'Greeting' } });
      fireEvent.change(within(form).getByRole('textbox', { name: 'Instructions' }), {
        target: { value: 'Greet {{customer}} by name.' },
      });
      fireEvent.click(within(form).getByRole('button', { name: 'Create' }));
    };

    it('creates and publishes the block, then references it at the end', async () => {
      stubLookups();
      const calls: unknown[] = [];
      stubCreateAndPublish(greetingPromptBlock, { calls });
      const orders = createInstructionBlock('Answer questions about orders.');
      renderBlocks([orders]);

      await createGreeting();

      await waitFor(() =>
        expect(onChange).toHaveBeenCalledWith([
          orders,
          expect.objectContaining({ type: 'prompt_block_ref', promptBlockId: 'greeting' }),
        ]),
      );
      expect(calls).toEqual([
        { create: { name: 'Greeting', content: 'Greet {{customer}} by name.' } },
        'list versions',
        'activate greeting-v1',
      ]);
    });

    it('adds the reference to the instructions as they are once the create answers', async () => {
      stubLookups();
      let letCreateThrough: () => void = () => {};
      const answerCreate = new Promise<void>(resolve => {
        letCreateThrough = resolve;
      });
      const calls: unknown[] = [];
      stubCreateAndPublish(greetingPromptBlock, { calls, answerCreate });
      const orders = createInstructionBlock('Answer questions about orders.');
      const { rerender } = renderBlocks([orders]);

      await createGreeting();
      await waitFor(() => expect(calls).toHaveLength(1));
      rerender(
        <TestLinkProvider>
          <TooltipProvider>
            <StudioAgentCMSBlocks items={[]} onChange={onChange} />
          </TooltipProvider>
        </TestLinkProvider>,
      );
      letCreateThrough();

      await waitFor(() =>
        expect(onChange).toHaveBeenCalledWith([
          expect.objectContaining({ type: 'prompt_block_ref', promptBlockId: 'greeting' }),
        ]),
      );
      expect(onChange).not.toHaveBeenCalledWith(expect.arrayContaining([orders]));
    });
  });

  describe('saving a text block as a prompt block', () => {
    it('creates the prompt block and references it in the block’s place', async () => {
      stubLookups();
      const calls: unknown[] = [];
      stubCreateAndPublish(ordersPromptBlock, { calls });
      renderBlocks([createInstructionBlock('Answer questions about orders.')]);

      fireEvent.click(screen.getByRole('button', { name: 'Actions for Block 1' }));
      choose(await screen.findByRole('menuitem', { name: 'Save as shared block' }));
      const dialog = await screen.findByRole('dialog', { name: 'Save as shared block' });
      fireEvent.change(within(dialog).getByRole('textbox', { name: 'Name' }), { target: { value: 'Orders' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

      await waitFor(() =>
        expect(onChange).toHaveBeenCalledWith([
          expect.objectContaining({ type: 'prompt_block_ref', promptBlockId: 'orders' }),
        ]),
      );
      // Published, so the agent can be saved with the reference.
      expect(calls).toEqual([
        { create: expect.objectContaining({ name: 'Orders', content: 'Answer questions about orders.' }) },
        'list versions',
        'activate orders-v1',
      ]);
    });
  });
});
