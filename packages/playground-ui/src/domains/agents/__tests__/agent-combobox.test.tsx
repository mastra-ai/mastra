// @vitest-environment jsdom
import type { GetAgentResponse } from '@mastra/client-js';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentCombobox } from '../agent-combobox';
import { AgentComboboxError } from '../agent-combobox-error';
import { AgentComboboxReloadError } from '../agent-combobox-reload-error';
import { AgentComboboxSkeleton } from '../agent-combobox-skeleton';
import { agentCatalog, supportAgent } from '../chat/__tests__/fixtures/agent-page';
import { Toaster, toast } from '@/lib/toast';
import { TestLinkProvider } from '@/test/link-provider';
import { recordRequests } from '@/test/record-requests';

/** The agents as `GET /api/agents` lists them, by registry key. An agent may come without a name. */
const agents: Record<string, GetAgentResponse> = {
  ...agentCatalog,
  unnamed: { ...supportAgent, id: 'unnamed', name: '' },
};

const picker = () => screen.getByRole<HTMLButtonElement>('combobox', { name: 'Switch agent' });

/** Opens the picker and picks the agent, as a user does. */
const pick = async (name: string) => {
  const user = userEvent.setup();
  await user.click(picker());
  await user.click(await screen.findByRole('option', { name }));
};

afterEach(() => {
  toast.dismiss();
});

describe('AgentCombobox', () => {
  describe('when the host has the agents', () => {
    it('offers them by name, or by key when they have none, without a request of its own', async () => {
      const requests = recordRequests();
      render(
        <TestLinkProvider>
          <AgentCombobox agents={agents} value="support" aria-label="Switch agent" />
        </TestLinkProvider>,
      );

      await userEvent.click(picker());

      expect(await screen.findByRole('option', { name: 'Echo Bot' })).not.toBeNull();
      expect(screen.getByRole('option', { name: 'unnamed' })).not.toBeNull();
      expect(requests).toEqual([]);
    });
  });

  describe('when an agent is picked without a change handler', () => {
    it('navigates to that agent', async () => {
      const navigate = vi.fn<(path: string) => void>();
      render(
        <TestLinkProvider navigate={navigate}>
          <AgentCombobox agents={agents} value="support" aria-label="Switch agent" />
        </TestLinkProvider>,
      );

      await pick('Echo Bot');

      expect(navigate).toHaveBeenCalledWith('/agents/echo');
    });
  });

  describe('when the current agent is picked again', () => {
    it('stays on it', async () => {
      const navigate = vi.fn<(path: string) => void>();
      render(
        <TestLinkProvider navigate={navigate}>
          <AgentCombobox agents={agents} value="support" aria-label="Switch agent" />
        </TestLinkProvider>,
      );

      await pick(supportAgent.name);

      expect(navigate).not.toHaveBeenCalled();
    });
  });

  describe('when an agent is picked with a change handler', () => {
    it('hands the agent key to the host instead of navigating', async () => {
      const navigate = vi.fn<(path: string) => void>();
      const onValueChange = vi.fn<(value: string) => void>();
      render(
        <TestLinkProvider navigate={navigate}>
          <AgentCombobox agents={agents} value="support" onValueChange={onValueChange} aria-label="Switch agent" />
        </TestLinkProvider>,
      );

      await pick('Echo Bot');

      expect(onValueChange).toHaveBeenCalledWith('echo');
      expect(navigate).not.toHaveBeenCalled();
    });
  });
});

describe('AgentComboboxSkeleton', () => {
  it('cannot be opened while the host loads the agents', () => {
    render(<AgentComboboxSkeleton aria-label="Switch agent" />);

    expect(picker().disabled).toBe(true);
    expect(picker().textContent).toContain('Loading agents...');
  });
});

describe('AgentComboboxError', () => {
  it('cannot be opened and says why the agents are missing', async () => {
    // The host's toaster is up before the picker reports anything.
    render(
      <>
        <Toaster />
        <AgentComboboxError error={new Error('Agents are unavailable')} aria-label="Switch agent" />
      </>,
    );

    expect(picker().disabled).toBe(true);
    expect(await screen.findByText('Error loading agents: Agents are unavailable')).not.toBeNull();
  });
});

describe('AgentComboboxReloadError', () => {
  it('says why loading the agents failed, beside a picker that still has them', async () => {
    render(
      <>
        <Toaster />
        <AgentComboboxReloadError error={new Error('Reload failed')} />
      </>,
    );

    expect(await screen.findByText('Error loading agents: Reload failed')).not.toBeNull();
  });
});
