import { DragDropContext, Droppable } from '@hello-pangea/dnd';
import { TooltipProvider } from '@mastra/playground-ui/components/Tooltip';
import { MastraReactProvider } from '@mastra/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgentCMSRefBlock } from '../agent-cms-blocks';
import type { AgentCMSRefBlockProps } from '../agent-cms-blocks';
import type { RefInstructionBlock } from '../agent-edit-page/utils/form-validation';
import { emptyStoredAgents, promptBlock } from './fixtures/prompt-blocks';
import { server } from '@/test/msw-server';

const BASE_URL = 'http://localhost:4111';

const refBlock = (promptBlockId: string): RefInstructionBlock => ({
  id: `ref-${promptBlockId}`,
  type: 'prompt_block_ref',
  promptBlockId,
});

// The ref block renders through `ContentBlock`'s `<Draggable>`, which requires a
// surrounding droppable/drag-drop context to mount.
const renderRefBlock = (
  block: RefInstructionBlock,
  props: Pick<AgentCMSRefBlockProps, 'onBlockChange' | 'onDelete' | 'onDereference' | 'schema' | 'readOnly'> = {},
) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MastraReactProvider baseUrl={BASE_URL}>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <DragDropContext onDragEnd={() => {}}>
            <Droppable droppableId="ref-block-test">
              {provided => (
                <div ref={provided.innerRef} {...provided.droppableProps}>
                  <AgentCMSRefBlock index={0} block={block} {...props} />
                  {provided.placeholder}
                </div>
              )}
            </Droppable>
          </DragDropContext>
        </TooltipProvider>
      </QueryClientProvider>
    </MastraReactProvider>,
  );
};

// The ref block always looks up which agents reference the block ("Used by").
const stubUsedByAgents = () =>
  server.use(http.get(`${BASE_URL}/api/stored/agents`, () => HttpResponse.json(emptyStoredAgents)));

afterEach(() => cleanup());

describe('AgentCMSRefBlock', () => {
  describe('when the referenced block is draft-only', () => {
    it('warns that the ref is skipped at runtime', async () => {
      stubUsedByAgents();
      server.use(
        http.get(`${BASE_URL}/api/stored/prompt-blocks/draft-block`, () =>
          // No activeVersionId ? draft ? runtime skips it.
          HttpResponse.json(promptBlock({ id: 'draft-block', name: 'Draft Block', status: 'draft' })),
        ),
      );

      renderRefBlock(refBlock('draft-block'));

      expect(await screen.findByText('Draft')).not.toBeNull();
      expect(screen.getByText('This block is skipped at runtime until it is published.')).not.toBeNull();
      // The draft warning is distinct from the unpublished-edits warning.
      expect(screen.queryByText('Unpublished edits')).toBeNull();
    });
  });

  describe('when the referenced block is published', () => {
    it('renders without any draft or unpublished-edits warning', async () => {
      stubUsedByAgents();
      server.use(
        http.get(`${BASE_URL}/api/stored/prompt-blocks/live-block`, () =>
          HttpResponse.json(
            promptBlock({ id: 'live-block', name: 'Live Block', status: 'published', activeVersionId: 'v1' }),
          ),
        ),
      );

      renderRefBlock(refBlock('live-block'));

      expect(await screen.findByText('Live Block')).not.toBeNull();
      expect(screen.queryByText('Draft')).toBeNull();
      expect(screen.queryByText('Unpublished edits')).toBeNull();
      expect(screen.queryByText(/skipped at runtime/)).toBeNull();
    });
  });

  describe('when the published block has newer edits', () => {
    it('warns that runtime uses the last published version', async () => {
      stubUsedByAgents();
      server.use(
        http.get(`${BASE_URL}/api/stored/prompt-blocks/edited-block`, () =>
          // Published (activeVersionId) but with unpublished edits (hasDraft).
          HttpResponse.json(
            promptBlock({
              id: 'edited-block',
              name: 'Edited Block',
              status: 'published',
              activeVersionId: 'v1',
              hasDraft: true,
            }),
          ),
        ),
      );

      renderRefBlock(refBlock('edited-block'));

      expect(await screen.findByText('Unpublished edits')).not.toBeNull();
      expect(
        screen.getByText('Runtime uses the last published version until these edits are published.'),
      ).not.toBeNull();
      expect(screen.queryByText('Draft')).toBeNull();
    });
  });

  describe('when the agent has request context variables', () => {
    const schema = { type: 'object', properties: { userPrompt: { type: 'string' } } };
    const stubLiveBlock = () => {
      stubUsedByAgents();
      server.use(
        http.get(`${BASE_URL}/api/stored/prompt-blocks/shared-default`, () =>
          HttpResponse.json(
            promptBlock({ id: 'shared-default', name: 'Shared Default', status: 'published', activeVersionId: 'v1' }),
          ),
        ),
      );
    };

    it('adds display conditions to this reference only', async () => {
      stubLiveBlock();
      const onBlockChange = vi.fn<NonNullable<AgentCMSRefBlockProps['onBlockChange']>>();

      renderRefBlock(refBlock('shared-default'), { onBlockChange, schema });

      fireEvent.click(await screen.findByRole('button', { name: 'Display Conditions' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Add rule' }));

      expect(onBlockChange).toHaveBeenCalledWith({
        ...refBlock('shared-default'),
        rules: { operator: 'AND', conditions: [expect.objectContaining({ operator: 'equals' })] },
      });
    });

    it('hides display conditions when read-only', async () => {
      stubLiveBlock();

      renderRefBlock(refBlock('shared-default'), { onBlockChange: vi.fn(), schema, readOnly: true });

      expect(await screen.findByText('Shared Default')).not.toBeNull();
      expect(screen.queryByRole('button', { name: 'Display Conditions' })).toBeNull();
    });
  });

  describe('when the referenced block is loading', () => {
    it('shows a loading state', async () => {
      stubUsedByAgents();
      let resolveBlock: () => void = () => {};
      const blockReady = new Promise<void>(resolve => {
        resolveBlock = resolve;
      });
      server.use(
        http.get(`${BASE_URL}/api/stored/prompt-blocks/slow-block`, async () => {
          await blockReady;
          return HttpResponse.json(promptBlock({ id: 'slow-block', name: 'Slow Block', status: 'draft' }));
        }),
      );

      renderRefBlock(refBlock('slow-block'));

      expect(await screen.findByRole('status', { name: 'Loading prompt block' })).not.toBeNull();

      resolveBlock();
      await waitFor(() => expect(screen.queryByRole('status', { name: 'Loading prompt block' })).toBeNull());
    });
  });

  describe('when the referenced block no longer exists', () => {
    it('shows a not-found message', async () => {
      stubUsedByAgents();
      server.use(http.get(`${BASE_URL}/api/stored/prompt-blocks/missing-block`, () => HttpResponse.json(null)));

      renderRefBlock(refBlock('missing-block'));

      expect(await screen.findByText('Prompt block not found (ID: missing-block)')).not.toBeNull();
    });
  });

  describe('its actions menu', () => {
    const openMenu = async () => {
      server.use(
        http.get(`${BASE_URL}/api/stored/agents`, () =>
          HttpResponse.json({
            ...emptyStoredAgents,
            agents: [{ id: 'triage', name: 'Triage bot', instructions: [{ type: 'prompt_block_ref', id: 'tone' }] }],
            total: 1,
          }),
        ),
        http.get(`${BASE_URL}/api/stored/prompt-blocks/tone`, () =>
          HttpResponse.json(
            promptBlock({ id: 'tone', name: 'Tone', description: 'How we sound', activeVersionId: 'v1' }),
          ),
        ),
      );
      const onDelete = vi.fn();
      const onDereference = vi.fn();
      renderRefBlock(refBlock('tone'), { onDelete, onDereference });
      fireEvent.click(await screen.findByRole('button', { name: 'Open actions for Tone' }));
      await screen.findByRole('menu');
      return { onDelete, onDereference };
    };

    it('names the prompt, who uses it, and offers plain actions', async () => {
      await openMenu();

      expect(screen.getByText('How we sound')).not.toBeNull();
      expect(await screen.findByText('Used by Triage bot')).not.toBeNull();
      expect(screen.getByRole('menuitem', { name: 'Open prompt' })).not.toBeNull();
      expect(screen.getByRole('menuitem', { name: 'Copy text into instructions' })).not.toBeNull();
      expect(screen.getByRole('menuitem', { name: 'Remove from instructions' })).not.toBeNull();
    });

    it('copies the prompt text into the instructions', async () => {
      const { onDereference } = await openMenu();
      const item = screen.getByRole('menuitem', { name: 'Copy text into instructions' });
      fireEvent.pointerDown(item, { pointerType: 'mouse', button: 0 });
      fireEvent.click(item, { detail: 1 });

      await waitFor(() => expect(onDereference).toHaveBeenCalledWith(0, 'Block content.'));
    });
  });
});
