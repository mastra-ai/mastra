// @vitest-environment jsdom
import { ThreadsPanelProvider, useThreadsPanel } from '@mastra/playground-ui/domains/agents/chat';
import type { CollapsiblePanelHandle } from '@mastra/playground-ui/resize/collapsible-panel';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgentPlaygroundView } from '../agent-playground/agent-playground-view';

const mobile = vi.hoisted(() => ({ value: false }));

vi.mock('@mastra/playground-ui/hooks/use-is-mobile', () => ({
  useIsMobile: () => mobile.value,
}));

vi.mock('@mastra/react/hooks/agents', () => ({
  useAgentVersions: () => ({ data: { versions: [] } }),
}));

vi.mock('../agent-layout', () => ({
  AgentLayout: ({ leftSlot, children }: { leftSlot?: ReactNode; children: ReactNode }) => (
    <>
      {leftSlot}
      {children}
    </>
  ),
}));

vi.mock('../agent-playground/agent-playground-config', () => ({
  AgentPlaygroundConfig: () => <div>Config</div>,
}));

vi.mock('../agent-playground/agent-playground-test-chat', () => ({
  AgentPlaygroundTestChat: () => <div>Test chat</div>,
}));

const RegisterPanel = ({ panel }: { panel: CollapsiblePanelHandle }) => {
  const threadsPanel = useThreadsPanel();
  return <div ref={() => threadsPanel?.registerPanel(panel)} />;
};

const renderEditor = () => {
  const panel: CollapsiblePanelHandle = { collapse: vi.fn(), expand: vi.fn(), toggle: vi.fn() };
  render(
    <ThreadsPanelProvider>
      <RegisterPanel panel={panel} />
      <AgentPlaygroundView
        agentId="chef-agent"
        hasMemory={false}
        onVersionSelect={vi.fn()}
        isDirty={false}
        isSavingDraft={false}
        isPublishing={false}
        hasDraft={false}
        readOnly={false}
        onSaveDraft={vi.fn()}
        onPublish={vi.fn()}
      />
    </ThreadsPanelProvider>,
  );
  return panel;
};

afterEach(() => {
  cleanup();
  mobile.value = false;
});

describe('AgentPlaygroundView', () => {
  it('hides the configuration panel from its header button', () => {
    const panel = renderEditor();

    fireEvent.click(screen.getByRole('button', { name: 'Hide configuration panel' }));

    expect(panel.collapse).toHaveBeenCalledTimes(1);
  });

  it('has no hide button on mobile, where the panel is a drawer', () => {
    mobile.value = true;
    renderEditor();

    expect(screen.queryByRole('button', { name: 'Hide configuration panel' })).toBeNull();
  });
});
