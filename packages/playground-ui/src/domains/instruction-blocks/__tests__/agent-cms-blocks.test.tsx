// @vitest-environment jsdom
import type { CreateStoredPromptBlockParams, StoredPromptBlockResponse } from '@mastra/client-js';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { AgentCMSBlocks } from '../agent-cms-blocks';
import { AgentCMSBlocksLayout } from '../agent-cms-blocks-layout';
import { createInstructionBlock, createRefInstructionBlock } from '../types';
import type { InstructionBlock, RefInstructionBlock } from '../types';
import { TestLinkProvider } from '@/test/link-provider';
import { renderWithProviders } from '@/test/render';

const orders = createInstructionBlock('Answer questions about orders.');
const blocks = [orders];

const tone: StoredPromptBlockResponse = {
  id: 'tone',
  status: 'published',
  activeVersionId: 'tone-v1',
  hasDraft: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  name: 'Tone',
  description: 'How the agent sounds',
  content: 'Be friendly.',
};

const created = (id: string) => vi.fn((_params: CreateStoredPromptBlockParams) => Promise.resolve({ id }));

type OnChange = (items: InstructionBlock[]) => void;

/** What a host draws for a reference once it has loaded the prompt: here, always the Tone prompt. */
const LoadedRef = ({ block }: { block: RefInstructionBlock }) => (
  <AgentCMSBlocks.Ref block={block} promptBlock={tone} onSaveContent={() => {}} />
);

interface BlocksHostProps {
  items: InstructionBlock[];
  onChange?: OnChange;
  schema?: { type: 'object'; properties: Record<string, { type: 'string' }> };
  readOnly?: boolean;
  onCreatePromptBlock?: (params: CreateStoredPromptBlockParams) => Promise<{ id: string }>;
  picker?: ReactNode;
  drawRef?: (block: RefInstructionBlock) => ReactNode;
}

/** Composes the parts the way a host does, with each reference drawn by `drawRef`. */
function BlocksHost({
  items,
  onChange = vi.fn<OnChange>(),
  schema,
  readOnly = false,
  onCreatePromptBlock,
  picker,
  drawRef = block => <LoadedRef key={block.id} block={block} />,
}: BlocksHostProps) {
  return (
    <TestLinkProvider>
      <AgentCMSBlocks items={items} onChange={onChange} schema={schema} readOnly={readOnly}>
        <AgentCMSBlocksLayout
          list={
            <AgentCMSBlocks.List>
              {items.map(block =>
                block.type === 'prompt_block_ref' ? (
                  drawRef(block)
                ) : (
                  <AgentCMSBlocks.Text key={block.id} block={block} onCreatePromptBlock={onCreatePromptBlock} />
                ),
              )}
            </AgentCMSBlocks.List>
          }
          addMenu={<AgentCMSBlocks.AddMenu picker={picker} />}
        />
      </AgentCMSBlocks>
    </TestLinkProvider>
  );
}

/** Renders the host, and `rerenderBlocks` renders it again in the same tree, as a host does when its data changes. */
function renderBlocks(items: InstructionBlock[], options: Omit<BlocksHostProps, 'items'> = {}) {
  const view = renderWithProviders(<BlocksHost items={items} {...options} />);
  const rerenderBlocks = (nextItems: InstructionBlock[], nextOptions: Omit<BlocksHostProps, 'items'> = {}) =>
    view.rerender(<BlocksHost items={nextItems} {...nextOptions} />);
  return { ...view, rerenderBlocks };
}

// Base UI commits a menu item only on a click preceded by a pointerdown on it.
function choose(item: HTMLElement) {
  fireEvent.pointerDown(item, { pointerType: 'mouse', button: 0 });
  fireEvent.click(item, { detail: 1 });
}

async function openActions(label = 'Block 1') {
  fireEvent.click(screen.getByRole('button', { name: `Actions for ${label}` }));
  return screen.findByRole('menu');
}

describe('AgentCMSBlocks', () => {
  describe('when a part is rendered outside the root', () => {
    it('says where it belongs', () => {
      const silence = vi.spyOn(console, 'error').mockImplementation(() => {});

      expect(() => renderWithProviders(<AgentCMSBlocks.Text block={orders} />)).toThrow(
        'AgentCMSBlocks parts must be rendered inside <AgentCMSBlocks>.',
      );
      silence.mockRestore();
    });
  });

  describe('a text block', () => {
    it('keeps its actions in one menu', async () => {
      renderBlocks(blocks, { onCreatePromptBlock: created('tone') });
      await openActions();

      expect(screen.getByRole('menuitem', { name: 'Save as shared block' })).toBeTruthy();
      expect(screen.getByRole('menuitem', { name: 'Delete block' })).toBeTruthy();
    });

    it('leaves Save as shared block out when the host cannot create one', async () => {
      renderBlocks(blocks);
      await openActions();

      expect(screen.queryByRole('menuitem', { name: 'Save as shared block' })).toBeNull();
      expect(screen.getByRole('menuitem', { name: 'Delete block' })).toBeTruthy();
    });

    it('deletes itself from the list', async () => {
      const onChange = vi.fn<OnChange>();
      const second = createInstructionBlock('Escalate refunds.');
      renderBlocks([...blocks, second], { onChange });
      await openActions();
      choose(screen.getByRole('menuitem', { name: 'Delete block' }));

      expect(onChange).toHaveBeenCalledWith([second]);
    });

    it('opens display conditions from the menu when there are variables to test', async () => {
      renderBlocks(blocks, { schema: { type: 'object', properties: { plan: { type: 'string' } } } });
      await openActions();
      choose(screen.getByRole('menuitem', { name: 'Display conditions' }));

      expect(await screen.findByRole('dialog', { name: /Display Conditions for Block 1/ })).toBeTruthy();
    });

    it('is named by its place in the list', () => {
      renderBlocks([...blocks, createInstructionBlock('Escalate refunds.')]);

      expect(screen.getByRole('textbox', { name: 'Block 2' }).textContent).toContain('Escalate refunds.');
    });

    it('offers nothing to change when read-only', () => {
      renderBlocks(blocks, { readOnly: true, onCreatePromptBlock: created('tone') });

      expect(screen.queryByRole('button', { name: 'Actions for Block 1' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Add block' })).toBeNull();
    });

    it('closes an open Save as shared block dialog when the host stops offering it', async () => {
      const onCreatePromptBlock = created('tone');
      const { rerenderBlocks } = renderBlocks(blocks, { onCreatePromptBlock });
      await openActions();
      choose(screen.getByRole('menuitem', { name: 'Save as shared block' }));
      expect(await screen.findByRole('dialog', { name: 'Save as shared block' })).toBeTruthy();

      rerenderBlocks(blocks);
      expect(screen.queryByRole('dialog', { name: 'Save as shared block' })).toBeNull();

      rerenderBlocks(blocks, { onCreatePromptBlock });
      expect(screen.queryByRole('dialog', { name: 'Save as shared block' })).toBeNull();
    });
  });

  describe('saving a text block as a shared block', () => {
    const saveAs = async (name: string) => {
      await openActions();
      choose(screen.getByRole('menuitem', { name: 'Save as shared block' }));
      const dialog = await screen.findByRole('dialog', { name: 'Save as shared block' });
      fireEvent.change(within(dialog).getByRole('textbox', { name: 'Name' }), { target: { value: name } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
      return dialog;
    };

    it('creates the shared block and references it in the block’s place', async () => {
      const onChange = vi.fn<OnChange>();
      const onCreatePromptBlock = created('orders');
      renderBlocks(blocks, { onChange, onCreatePromptBlock });

      await saveAs('Orders');

      await waitFor(() =>
        expect(onChange).toHaveBeenCalledWith([
          expect.objectContaining({ type: 'prompt_block_ref', promptBlockId: 'orders' }),
        ]),
      );
      expect(onCreatePromptBlock).toHaveBeenCalledWith({
        name: 'Orders',
        description: undefined,
        content: 'Answer questions about orders.',
        rules: undefined,
      });
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Save as shared block' })).toBeNull());
    });

    it('keeps the dialog open and says why when the host fails to create it', async () => {
      const onChange = vi.fn<OnChange>();
      renderBlocks(blocks, { onChange, onCreatePromptBlock: () => Promise.reject(new Error('Name taken')) });

      const dialog = await saveAs('Orders');

      expect((await within(dialog).findByRole('alert')).textContent).toContain('Name taken');
      expect(onChange).not.toHaveBeenCalled();
    });
    describe('when the host changes the list while the shared block is being created', () => {
      const refunds = createInstructionBlock('Escalate refunds.');

      /** A create the test finishes itself, once the host has changed the list. */
      const pendingCreate = () => {
        let finish: (created: { id: string }) => void = () => {};
        const onCreatePromptBlock = vi.fn(
          (_params: CreateStoredPromptBlockParams) =>
            new Promise<{ id: string }>(resolve => {
              finish = resolve;
            }),
        );
        return { onCreatePromptBlock, finish: (created: { id: string }) => finish(created) };
      };

      it('keeps the host’s change to another block', async () => {
        const onChange = vi.fn<OnChange>();
        const { onCreatePromptBlock, finish } = pendingCreate();
        const { rerenderBlocks } = renderBlocks([orders, refunds], { onChange, onCreatePromptBlock });
        await saveAs('Orders');
        await waitFor(() => expect(onCreatePromptBlock).toHaveBeenCalled());

        const editedRefunds = { ...refunds, content: 'Escalate refunds over $100.' };
        rerenderBlocks([orders, editedRefunds], { onChange, onCreatePromptBlock });
        finish({ id: 'orders' });

        await waitFor(() =>
          expect(onChange).toHaveBeenCalledWith([
            expect.objectContaining({ type: 'prompt_block_ref', promptBlockId: 'orders' }),
            editedRefunds,
          ]),
        );
      });

      it('leaves the block out once the host removed it', async () => {
        const onChange = vi.fn<OnChange>();
        const { onCreatePromptBlock, finish } = pendingCreate();
        const { rerenderBlocks } = renderBlocks([orders, refunds], { onChange, onCreatePromptBlock });
        await saveAs('Orders');
        await waitFor(() => expect(onCreatePromptBlock).toHaveBeenCalled());

        rerenderBlocks([refunds], { onChange, onCreatePromptBlock });
        finish({ id: 'orders' });
        // Lets the create's continuation run before checking that it changed nothing.
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(onChange).not.toHaveBeenCalled();
      });

      it('leaves the list as it is once the blocks became read-only', async () => {
        const onChange = vi.fn<OnChange>();
        const { onCreatePromptBlock, finish } = pendingCreate();
        const { rerenderBlocks } = renderBlocks([orders, refunds], { onChange, onCreatePromptBlock });
        await saveAs('Orders');
        await waitFor(() => expect(onCreatePromptBlock).toHaveBeenCalled());

        rerenderBlocks([orders, refunds], { onChange, onCreatePromptBlock, readOnly: true });
        finish({ id: 'orders' });
        // Lets the create's continuation run before checking that it changed nothing.
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(onChange).not.toHaveBeenCalled();
      });
    });
  });

  describe('adding a text block', () => {
    it('adds it at the end', async () => {
      const onChange = vi.fn<OnChange>();
      renderBlocks(blocks, { onChange });
      fireEvent.click(screen.getByRole('button', { name: 'Add block' }));
      choose(await screen.findByRole('menuitem', { name: 'Text' }));

      expect(onChange).toHaveBeenCalledWith([orders, expect.objectContaining({ type: 'prompt_block', content: '' })]);
    });

    it('puts the caret in it', async () => {
      function Host() {
        const [items, setItems] = useState<InstructionBlock[]>(blocks);
        return (
          <AgentCMSBlocks items={items} onChange={setItems}>
            <AgentCMSBlocksLayout
              list={
                <AgentCMSBlocks.List>
                  {items.map(block =>
                    block.type === 'prompt_block' ? <AgentCMSBlocks.Text key={block.id} block={block} /> : null,
                  )}
                </AgentCMSBlocks.List>
              }
              addMenu={<AgentCMSBlocks.AddMenu />}
            />
          </AgentCMSBlocks>
        );
      }
      renderWithProviders(<Host />);
      fireEvent.click(screen.getByRole('button', { name: 'Add block' }));
      choose(await screen.findByRole('menuitem', { name: 'Text' }));

      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Block 2' })));
    });
  });

  describe('a reference to a shared block', () => {
    const ref = createRefInstructionBlock('tone');

    it('shows the prompt the host loaded, named by its place in the list', () => {
      renderBlocks([...blocks, ref]);

      expect(screen.getByRole('textbox', { name: 'Tone' }).textContent).toContain('Be friendly.');
      expect(screen.getByLabelText('Drag Block 2')).toBeTruthy();
    });

    it('is removed from the instructions from its menu', async () => {
      const onChange = vi.fn<OnChange>();
      renderBlocks([...blocks, ref], { onChange });
      fireEvent.click(screen.getByRole('button', { name: 'Open actions for Tone' }));
      choose(await screen.findByRole('menuitem', { name: 'Remove from instructions' }));

      expect(onChange).toHaveBeenCalledWith(blocks);
    });

    it('copies the prompt text into the instructions with its conditions', async () => {
      const onChange = vi.fn<OnChange>();
      const rules = { operator: 'AND' as const, conditions: [] };
      renderBlocks([{ ...ref, rules }], { onChange });
      fireEvent.click(screen.getByRole('button', { name: 'Open actions for Tone' }));
      choose(await screen.findByRole('menuitem', { name: 'Copy text into instructions' }));

      expect(onChange).toHaveBeenCalledWith([
        expect.objectContaining({ type: 'prompt_block', content: 'Be friendly.', rules }),
      ]);
    });

    it('shows a skeleton while the host loads it', () => {
      renderBlocks([ref], { drawRef: block => <AgentCMSBlocks.RefSkeleton key={block.id} block={block} /> });

      expect(screen.getByRole('status', { name: 'Loading shared block' })).toBeTruthy();
    });

    it('says when the prompt failed to load', () => {
      renderBlocks([ref], { drawRef: block => <AgentCMSBlocks.RefError key={block.id} block={block} /> });

      expect(screen.getByText("Couldn't load this shared block.")).toBeTruthy();
    });

    describe('when the prompt no longer exists', () => {
      const drawRef = (block: RefInstructionBlock) => <AgentCMSBlocks.RefMissing key={block.id} block={block} />;

      it('says so', () => {
        renderBlocks([ref], { drawRef });

        expect(screen.getByText('Shared block not found (ID: tone)')).toBeTruthy();
      });

      it('can still be removed from the instructions', () => {
        const onChange = vi.fn<OnChange>();
        renderBlocks([...blocks, ref], { onChange, drawRef });
        fireEvent.click(screen.getByRole('button', { name: 'Remove Block 2 from instructions' }));

        expect(onChange).toHaveBeenCalledWith(blocks);
      });

      it('cannot be removed when read-only', () => {
        renderBlocks([ref], { readOnly: true, drawRef });

        expect(screen.queryByRole('button', { name: 'Remove Block 1 from instructions' })).toBeNull();
      });
    });
  });

  describe('adding a shared block', () => {
    it('is offered only when the host can pick one', async () => {
      renderBlocks(blocks);
      fireEvent.click(screen.getByRole('button', { name: 'Add block' }));
      await screen.findByRole('menuitem', { name: 'Text' });

      expect(screen.queryByRole('menuitem', { name: 'Shared block' })).toBeNull();
    });

    it('adds the prompt picked in the dialog at the end and closes it', async () => {
      const onChange = vi.fn<OnChange>();
      renderBlocks(blocks, {
        onChange,
        picker: <AgentCMSBlocks.Picker blocks={[tone]} page={0} hasMore={false} onPageChange={vi.fn()} />,
      });
      fireEvent.click(screen.getByRole('button', { name: 'Add block' }));
      choose(await screen.findByRole('menuitem', { name: 'Shared block' }));
      const dialog = await screen.findByRole('dialog', { name: 'Select a shared block' });
      fireEvent.click(within(dialog).getByText('Tone'));

      expect(onChange).toHaveBeenCalledWith([
        orders,
        expect.objectContaining({ type: 'prompt_block_ref', promptBlockId: 'tone' }),
      ]);
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Select a shared block' })).toBeNull());
    });

    it('starts each opening with no search', async () => {
      renderBlocks(blocks, {
        picker: <AgentCMSBlocks.Picker blocks={[tone]} page={0} hasMore={false} onPageChange={vi.fn()} />,
      });
      const openPicker = async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Add block' }));
        choose(await screen.findByRole('menuitem', { name: 'Shared block' }));
        return screen.findByRole('dialog', { name: 'Select a shared block' });
      };

      const first = await openPicker();
      fireEvent.change(within(first).getByPlaceholderText('Search shared blocks'), { target: { value: 'nothing' } });
      fireEvent.keyDown(first, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Select a shared block' })).toBeNull());

      const second = await openPicker();
      expect(within(second).getByPlaceholderText<HTMLInputElement>('Search shared blocks').value).toBe('');
      expect(within(second).getByText('Tone')).toBeTruthy();
    });

    it('creates the first shared block from the empty picker and adds it at the end', async () => {
      const onChange = vi.fn<OnChange>();
      const onCreate = vi.fn().mockResolvedValue({ id: 'greeting' });
      renderBlocks(blocks, {
        onChange,
        picker: (
          <AgentCMSBlocks.Picker blocks={[]} page={0} hasMore={false} onPageChange={vi.fn()} onCreate={onCreate} />
        ),
      });
      fireEvent.click(screen.getByRole('button', { name: 'Add block' }));
      choose(await screen.findByRole('menuitem', { name: 'Shared block' }));
      const picker = await screen.findByRole('dialog', { name: 'Select a shared block' });
      expect(within(picker).queryByPlaceholderText('Search shared blocks')).toBeNull();
      fireEvent.click(within(picker).getByRole('button', { name: 'New shared block' }));

      const form = await screen.findByRole('dialog', { name: 'New shared block' });
      const create = within(form).getByRole('button', { name: 'Create' });
      expect(create.hasAttribute('disabled')).toBe(true);
      fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Greeting' } });
      fireEvent.change(within(form).getByLabelText('Instructions'), { target: { value: 'Greet {{customer}}.' } });
      fireEvent.click(create);

      await waitFor(() =>
        expect(onCreate).toHaveBeenCalledWith({
          name: 'Greeting',
          description: undefined,
          content: 'Greet {{customer}}.',
        }),
      );
      await waitFor(() =>
        expect(onChange).toHaveBeenCalledWith([
          orders,
          expect.objectContaining({ type: 'prompt_block_ref', promptBlockId: 'greeting' }),
        ]),
      );
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New shared block' })).toBeNull());
    });

    it('adds the created block to the list as the host has it once creating finishes', async () => {
      const onChange = vi.fn<OnChange>();
      let finish: (created: { id: string }) => void = () => {};
      const onCreate = vi.fn(
        (_params: CreateStoredPromptBlockParams) =>
          new Promise<{ id: string }>(resolve => {
            finish = resolve;
          }),
      );
      const picker = (
        <AgentCMSBlocks.Picker blocks={[]} page={0} hasMore={false} onPageChange={vi.fn()} onCreate={onCreate} />
      );
      const { rerenderBlocks } = renderBlocks(blocks, { onChange, picker });
      fireEvent.click(screen.getByRole('button', { name: 'Add block' }));
      choose(await screen.findByRole('menuitem', { name: 'Shared block' }));
      fireEvent.click(await screen.findByRole('button', { name: 'New shared block' }));
      const form = await screen.findByRole('dialog', { name: 'New shared block' });
      fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Greeting' } });
      fireEvent.change(within(form).getByLabelText('Instructions'), { target: { value: 'Hi' } });
      fireEvent.click(within(form).getByRole('button', { name: 'Create' }));
      await waitFor(() => expect(onCreate).toHaveBeenCalled());

      rerenderBlocks([], { onChange, picker });
      finish({ id: 'greeting' });

      await waitFor(() =>
        expect(onChange).toHaveBeenCalledWith([
          expect.objectContaining({ type: 'prompt_block_ref', promptBlockId: 'greeting' }),
        ]),
      );
      expect(onChange).not.toHaveBeenCalledWith(expect.arrayContaining([orders]));
    });

    it('keeps the new shared block form open with the error when creating fails', async () => {
      const onChange = vi.fn<OnChange>();
      renderBlocks(blocks, {
        onChange,
        picker: (
          <AgentCMSBlocks.Picker
            blocks={[]}
            page={0}
            hasMore={false}
            onPageChange={vi.fn()}
            onCreate={vi.fn().mockRejectedValue(new Error('Name taken'))}
          />
        ),
      });
      fireEvent.click(screen.getByRole('button', { name: 'Add block' }));
      choose(await screen.findByRole('menuitem', { name: 'Shared block' }));
      fireEvent.click(await screen.findByRole('button', { name: 'New shared block' }));
      const form = await screen.findByRole('dialog', { name: 'New shared block' });
      fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Greeting' } });
      fireEvent.change(within(form).getByLabelText('Instructions'), { target: { value: 'Hi' } });
      fireEvent.click(within(form).getByRole('button', { name: 'Create' }));

      expect((await within(form).findByRole('alert')).textContent).toContain('Name taken');
      expect(screen.getByRole('dialog', { name: 'New shared block' })).toBeTruthy();
      expect(onChange).not.toHaveBeenCalled();
    });

    it('offers no create action without onCreate', async () => {
      renderBlocks(blocks, {
        picker: <AgentCMSBlocks.Picker blocks={[]} page={0} hasMore={false} onPageChange={vi.fn()} />,
      });
      fireEvent.click(screen.getByRole('button', { name: 'Add block' }));
      choose(await screen.findByRole('menuitem', { name: 'Shared block' }));
      const picker = await screen.findByRole('dialog', { name: 'Select a shared block' });
      expect(within(picker).getByText('No shared blocks yet')).toBeTruthy();
      expect(within(picker).queryByRole('button', { name: 'New shared block' })).toBeNull();
    });
  });
});
