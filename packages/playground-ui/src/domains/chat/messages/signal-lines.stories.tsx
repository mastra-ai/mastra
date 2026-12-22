import type { Meta, StoryObj } from '@storybook/react-vite';
import { forwardRef } from 'react';
import type { AnchorHTMLAttributes, ReactNode } from 'react';

import { KnowledgeLinksProvider } from '../knowledge/knowledge-links';
import { PinnedKnowledgeActivity } from '../knowledge/pinned-knowledge';
import type { PinnedKnowledge } from '../knowledge/pinned-knowledge-data';
import { SkillMessage } from './skill-message';
import { NotificationActivity, SignalActivity } from '@/ds/components/ai/activity';
import { TooltipProvider } from '@/ds/components/Tooltip';

const Anchor = forwardRef<HTMLAnchorElement, AnchorHTMLAttributes<HTMLAnchorElement>>((props, ref) => (
  <a ref={ref} {...props} />
));

const SCOPE = 'org:org_01KPRK1TA1J73YAV6ARRZYFM66';

const pinnedDelta: PinnedKnowledge = {
  mode: 'delta',
  rows: [
    {
      id: 'p-lens',
      name: 'Security review lens',
      scope: SCOPE,
      change: 'add',
      text: 'Security review lens (p-lens): Check every new endpoint for authorization.',
    },
    {
      id: 'p-dispatch',
      name: 'Dispatch rules',
      scope: SCOPE,
      change: 'change',
      text: 'Dispatch rules (p-dispatch): Route billing work to the billing board.',
    },
  ],
};

const pinnedSnapshot: PinnedKnowledge = {
  mode: 'snapshot',
  rows: [{ id: 'p-esc', name: 'Escalation process', text: 'Escalation process (p-esc): Escalate refunds over $100.' }],
};

const scopes = 'Your session has access to:\n- org:org_01 (viewer)\n- thread:t_01 (owner)';

function Transcript({ children }: { children: ReactNode }) {
  return (
    <TooltipProvider>
      <KnowledgeLinksProvider pageHref={id => `/knowledge?page=${id}&view=page`} Link={Anchor}>
        <div className="flex w-180 max-w-full flex-col items-start text-body text-foreground">{children}</div>
      </KnowledgeLinksProvider>
    </TooltipProvider>
  );
}

/**
 * The lines a transcript draws for what reaches the agent besides the person's messages: notifications, pinned
 * Knowledge, state and reactive signals, skills and reminders. They lead the reply, so they read at answer size.
 */
const meta: Meta<typeof Transcript> = {
  title: 'AI/Messages/Signal Lines',
  component: Transcript,
  parameters: {
    layout: 'padded',
    // The stories lay out their own examples, so there are no props to change here.
    controls: { disable: true },
  },
};

export default meta;
type Story = StoryObj<typeof Transcript>;

/** A Factory turn's context, as it lands ahead of the reply. */
export const InTranscript: Story = {
  render: () => (
    <Transcript>
      <NotificationActivity
        label="factory"
        message="Your previous run was interrupted because the worker running it stopped. Start a new run to pick up where it left off."
      />
      <PinnedKnowledgeActivity pinned={pinnedDelta} defaultOpen />
      <PinnedKnowledgeActivity pinned={pinnedSnapshot} />
      <SignalActivity kind="state" label="knowledge-scopes" mode="snapshot" message={scopes} />
      <SignalActivity
        kind="state"
        label="current-time"
        mode="delta"
        message="UTC: Thursday, December 17, 2026 at 11:47 AM UTC"
      />
      <SignalActivity kind="state" label="factory-work-item" mode="snapshot" message={'Card #33674\nBuild the plan.'} />
      <SignalActivity kind="state" label="factory-phase" mode="delta" message={'Phase: Building\nFrom: Planning'} />
      <SkillMessage
        activation={{ name: 'factory-review', instructions: 'Review the pull request at its current head.' }}
      />
      <SignalActivity
        kind="reminder"
        label="Project instructions"
        detail="/workspace/mastra/AGENTS.md"
        message="Use the most specific AGENTS.md for the package you change."
      />
    </Transcript>
  ),
};

/** The same lines opened: each keeps its own body, such as the copyable scopes and a notification's link. */
export const Opened: Story = {
  render: () => (
    <Transcript>
      <NotificationActivity
        label="github"
        message="A reviewer requested changes on the pull request."
        priority="urgent"
        status="open"
        pending="2"
        link={{ href: 'https://github.com/mastra-ai/mastra/pull/33740', label: 'Open on GitHub' }}
        defaultOpen
      />
      <SignalActivity kind="state" label="knowledge-scopes" mode="snapshot" message={scopes} copyable defaultOpen />
      <SkillMessage
        activation={{
          name: 'factory-review',
          arguments: '#33674',
          instructions: 'Review the pull request at its current head.\n\n- Read the diff\n- Run the tests',
        }}
        defaultOpen
      />
    </Transcript>
  ),
};
