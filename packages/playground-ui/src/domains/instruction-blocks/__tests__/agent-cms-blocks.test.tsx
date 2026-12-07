// @vitest-environment jsdom
import type { CreateStoredPromptBlockParams, StoredPromptBlockResponse } from '@mastra/client-js';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { AgentCMSBlocks } from '../agent-cms-blocks';
import type { AgentCMSBlocksProps } from '../agent-cms-blocks';
import { useAgentCMSRefBlockContext } from '../agent-cms-ref-block-context';
import { PromptBlockPickerDialog } from '../prompt-block-picker-dialog';
import { createInstructionBlock, createRefInstructionBlock } from '../types';
import type { InstructionBlock } from '../types';
import { renderWithProviders } from '@/test/render';

const blocks = [createInstructionBlock('Answer questions about orders.')];

// The host draws each reference; these tests only need to see where it lands.
function StubRefBlock() {
  const { block, index } = useAgentCMSRefBlockContext();
  return <p>{`Reference to ${block.promptBlockId} at ${index + 1}`}</p>;
}

const refBlockSlot = <StubRefBlock />;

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
  it('keeps a block’s actions in one menu', async () => {
    renderWithProviders(
      <AgentCMSBlocks
        items={blocks}
        onChange={vi.fn()}
        refBlockSlot={refBlockSlot}
        onCreatePromptBlock={created('tone')}
      />,
    );
    await openActions();

    expect(screen.getByRole('menuitem', { name: 'Save as prompt block' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Delete block' })).toBeTruthy();
  });

  it('leaves Save as prompt block out when the host cannot create one', async () => {
    renderWithProviders(<AgentCMSBlocks items={blocks} onChange={vi.fn()} refBlockSlot={refBlockSlot} />);
    await openActions();

    expect(screen.queryByRole('menuitem', { name: 'Save as prompt block' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Delete block' })).toBeTruthy();
  });

  it('opens display conditions from the menu when there are variables to test', async () => {
    const schema = { type: 'object' as const, properties: { plan: { type: 'string' as const } } };
    renderWithProviders(
      <AgentCMSBlocks items={blocks} onChange={vi.fn()} schema={schema} refBlockSlot={refBlockSlot} />,
    );
    await openActions();
    choose(screen.getByRole('menuitem', { name: 'Display conditions' }));

    expect(await screen.findByRole('dialog', { name: /Display Conditions for Block 1/ })).toBeTruthy();
  });

  it('names each text block by its place in the list', () => {
    renderWithProviders(
      <AgentCMSBlocks
        items={[...blocks, createInstructionBlock('Escalate refunds.')]}
        onChange={vi.fn()}
        refBlockSlot={refBlockSlot}
      />,
    );

    expect(screen.getByRole('textbox', { name: 'Block 2' }).textContent).toContain('Escalate refunds.');
  });

  it('adds a text block at the end', async () => {
    const onChange = vi.fn();
    renderWithProviders(<AgentCMSBlocks items={blocks} onChange={onChange} refBlockSlot={refBlockSlot} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add block' }));
    choose(await screen.findByRole('menuitem', { name: 'Text' }));

    expect(onChange).toHaveBeenCalledWith([blocks[0], expect.objectContaining({ type: 'prompt_block', content: '' })]);
  });

  it('puts the caret in a text block it adds', async () => {
    function Host() {
      const [items, setItems] = useState<InstructionBlock[]>(blocks);
      return <AgentCMSBlocks items={items} onChange={setItems} refBlockSlot={refBlockSlot} />;
    }
    renderWithProviders(<Host />);
    fireEvent.click(screen.getByRole('button', { name: 'Add block' }));
    choose(await screen.findByRole('menuitem', { name: 'Text' }));

    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Block 2' })));
  });

  it('closes an open Save as prompt block dialog when the host stops offering it', async () => {
    const onCreatePromptBlock = created('tone');
    const props = { items: blocks, onChange: vi.fn(), refBlockSlot };
    const { rerender } = renderWithProviders(<AgentCMSBlocks {...props} onCreatePromptBlock={onCreatePromptBlock} />);
    await openActions();
    choose(screen.getByRole('menuitem', { name: 'Save as prompt block' }));
    expect(await screen.findByRole('dialog', { name: 'Save as prompt block' })).toBeTruthy();

    rerender(<AgentCMSBlocks {...props} />);
    expect(screen.queryByRole('dialog', { name: 'Save as prompt block' })).toBeNull();

    rerender(<AgentCMSBlocks {...props} onCreatePromptBlock={onCreatePromptBlock} />);
    expect(screen.queryByRole('dialog', { name: 'Save as prompt block' })).toBeNull();
  });

  describe('saving a text block as a prompt block', () => {
    const saveAs = async (name: string) => {
      await openActions();
      choose(screen.getByRole('menuitem', { name: 'Save as prompt block' }));
      const dialog = await screen.findByRole('dialog', { name: 'Save as prompt block' });
      fireEvent.change(within(dialog).getByRole('textbox', { name: 'Name' }), { target: { value: name } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
      return dialog;
    };

    it('creates the prompt block and references it in the block’s place', async () => {
      const onChange = vi.fn<AgentCMSBlocksProps['onChange']>();
      const onCreatePromptBlock = created('orders');
      renderWithProviders(
        <AgentCMSBlocks
          items={blocks}
          onChange={onChange}
          refBlockSlot={refBlockSlot}
          onCreatePromptBlock={onCreatePromptBlock}
        />,
      );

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
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Save as prompt block' })).toBeNull());
    });

    it('keeps the dialog open and says why when the host fails to create it', async () => {
      const onChange = vi.fn<AgentCMSBlocksProps['onChange']>();
      renderWithProviders(
        <AgentCMSBlocks
          items={blocks}
          onChange={onChange}
          refBlockSlot={refBlockSlot}
          onCreatePromptBlock={() => Promise.reject(new Error('Name taken'))}
        />,
      );

      const dialog = await saveAs('Orders');

      expect((await within(dialog).findByRole('alert')).textContent).toContain('Name taken');
      expect(onChange).not.toHaveBeenCalled();
    });
  });

  describe('references to shared prompts', () => {
    it('draws each one through the host', () => {
      renderWithProviders(
        <AgentCMSBlocks
          items={[...blocks, createRefInstructionBlock('tone')]}
          onChange={vi.fn()}
          refBlockSlot={refBlockSlot}
        />,
      );

      expect(screen.getByText('Reference to tone at 2')).toBeTruthy();
    });

    it('offers adding one only when the host can pick it', async () => {
      renderWithProviders(<AgentCMSBlocks items={blocks} onChange={vi.fn()} refBlockSlot={refBlockSlot} />);
      fireEvent.click(screen.getByRole('button', { name: 'Add block' }));
      await screen.findByRole('menuitem', { name: 'Text' });

      expect(screen.queryByRole('menuitem', { name: 'Shared prompt' })).toBeNull();
    });

    it('adds the prompt picked in the dialog', async () => {
      const onChange = vi.fn<AgentCMSBlocksProps['onChange']>();
      renderWithProviders(
        <AgentCMSBlocks
          items={blocks}
          onChange={onChange}
          refBlockSlot={refBlockSlot}
          promptBlockPickerSlot={
            <PromptBlockPickerDialog blocks={[tone]} page={0} hasMore={false} onPageChange={vi.fn()} />
          }
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Add block' }));
      choose(await screen.findByRole('menuitem', { name: 'Shared prompt' }));
      const dialog = await screen.findByRole('dialog', { name: 'Select a prompt block' });
      fireEvent.click(within(dialog).getByText('Tone'));

      expect(onChange).toHaveBeenCalledWith([
        blocks[0],
        expect.objectContaining({ type: 'prompt_block_ref', promptBlockId: 'tone' }),
      ]);
    });
  });
});
