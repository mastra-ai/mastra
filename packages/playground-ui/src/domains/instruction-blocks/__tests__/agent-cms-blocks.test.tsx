// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { AgentCMSBlocks } from '../agent-cms-blocks';
import { createInstructionBlock } from '../types';
import { renderWithProviders } from '@/test/render';

const blocks = [createInstructionBlock('Answer questions about orders.')];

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
    renderWithProviders(<AgentCMSBlocks items={blocks} onChange={vi.fn()} />);
    await openActions();

    expect(screen.getByRole('menuitem', { name: 'Save as prompt block' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Delete block' })).toBeTruthy();
  });

  it('leaves Save as prompt block out when the host turns it off', async () => {
    renderWithProviders(<AgentCMSBlocks items={blocks} onChange={vi.fn()} canSaveAsPromptBlock={false} />);
    await openActions();

    expect(screen.queryByRole('menuitem', { name: 'Save as prompt block' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Delete block' })).toBeTruthy();
  });

  it('opens display conditions from the menu when there are variables to test', async () => {
    const schema = { type: 'object' as const, properties: { plan: { type: 'string' as const } } };
    renderWithProviders(<AgentCMSBlocks items={blocks} onChange={vi.fn()} schema={schema} />);
    await openActions();
    choose(screen.getByRole('menuitem', { name: 'Display conditions' }));

    expect(await screen.findByRole('dialog', { name: /Display Conditions for Block 1/ })).toBeTruthy();
  });

  it('names each text block by its place in the list', () => {
    renderWithProviders(
      <AgentCMSBlocks items={[...blocks, createInstructionBlock('Escalate refunds.')]} onChange={vi.fn()} />,
    );

    expect(screen.getByRole('textbox', { name: 'Block 2' }).textContent).toContain('Escalate refunds.');
  });

  it('adds a text block at the end', async () => {
    const onChange = vi.fn();
    renderWithProviders(<AgentCMSBlocks items={blocks} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add block' }));
    choose(await screen.findByRole('menuitem', { name: 'Text' }));

    expect(onChange).toHaveBeenCalledWith([blocks[0], expect.objectContaining({ type: 'prompt_block', content: '' })]);
  });

  it('puts the caret in a text block it adds', async () => {
    function Host() {
      const [items, setItems] = useState(blocks);
      return <AgentCMSBlocks items={items} onChange={setItems} />;
    }
    renderWithProviders(<Host />);
    fireEvent.click(screen.getByRole('button', { name: 'Add block' }));
    choose(await screen.findByRole('menuitem', { name: 'Text' }));

    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Block 2' })));
  });

  it('closes an open Save as prompt block dialog when the host turns saving off', async () => {
    const { rerender } = renderWithProviders(<AgentCMSBlocks items={blocks} onChange={vi.fn()} />);
    await openActions();
    choose(screen.getByRole('menuitem', { name: 'Save as prompt block' }));
    expect(await screen.findByRole('dialog', { name: 'Save as prompt block' })).toBeTruthy();

    rerender(<AgentCMSBlocks items={blocks} onChange={vi.fn()} canSaveAsPromptBlock={false} />);
    expect(screen.queryByRole('dialog', { name: 'Save as prompt block' })).toBeNull();

    rerender(<AgentCMSBlocks items={blocks} onChange={vi.fn()} />);
    expect(screen.queryByRole('dialog', { name: 'Save as prompt block' })).toBeNull();
  });
});
