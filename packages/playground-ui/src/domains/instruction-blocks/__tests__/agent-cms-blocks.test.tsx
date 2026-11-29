// @vitest-environment jsdom
import { screen } from '@testing-library/react';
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
});
