// @vitest-environment jsdom
import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AgentCMSBlocks } from '../agent-cms-blocks';
import { createInstructionBlock } from '../types';
import { renderWithProviders } from '@/test/render';

const blocks = [createInstructionBlock('Answer questions about orders.')];

describe('AgentCMSBlocks', () => {
  it('offers Save as prompt block on a block with content', () => {
    renderWithProviders(<AgentCMSBlocks items={blocks} onChange={vi.fn()} />);

    expect(screen.getByRole('button', { name: 'Save as prompt block' })).toBeTruthy();
  });

  it('leaves Save as prompt block out when the host turns it off', () => {
    renderWithProviders(<AgentCMSBlocks items={blocks} onChange={vi.fn()} canSaveAsPromptBlock={false} />);

    expect(screen.queryByRole('button', { name: 'Save as prompt block' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Delete block' })).toBeTruthy();
  });

  it('names each text block by its place in the list', () => {
    renderWithProviders(
      <AgentCMSBlocks items={[...blocks, createInstructionBlock('Escalate refunds.')]} onChange={vi.fn()} />,
    );

    expect(screen.getByRole('textbox', { name: 'Block 2' }).textContent).toContain('Escalate refunds.');
  });

  it('names the add block buttons', () => {
    renderWithProviders(<AgentCMSBlocks items={blocks} onChange={vi.fn()} />);

    expect(screen.getByRole('button', { name: 'Add block' })).toBeTruthy();
  });

  it('closes an open Save as prompt block dialog when the host turns saving off', () => {
    const { rerender } = renderWithProviders(<AgentCMSBlocks items={blocks} onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save as prompt block' }));
    expect(screen.getByRole('dialog', { name: 'Save as prompt block' })).toBeTruthy();

    rerender(<AgentCMSBlocks items={blocks} onChange={vi.fn()} canSaveAsPromptBlock={false} />);
    expect(screen.queryByRole('dialog', { name: 'Save as prompt block' })).toBeNull();

    rerender(<AgentCMSBlocks items={blocks} onChange={vi.fn()} />);
    expect(screen.queryByRole('dialog', { name: 'Save as prompt block' })).toBeNull();
  });
});
