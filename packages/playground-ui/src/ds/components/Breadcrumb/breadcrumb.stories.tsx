import type { Meta, StoryObj } from '@storybook/react-vite';
import type { ReactNode } from 'react';
import { AgentIcon } from '../../icons/AgentIcon';
import { DatasetsIcon } from '../../icons/DatasetsIcon';
import { Icon } from '../../icons/Icon';
import { WorkflowIcon } from '../../icons/WorkflowIcon';
import { WorkspacesIcon } from '../../icons/WorkspacesIcon';
import { Button } from '../Button';
import { Combobox } from '../Combobox';
import { CopyButton } from '../CopyButton';
import { Header } from '../Header';
import { Txt } from '../Txt';
import { Breadcrumb, Crumb, CrumbChevron } from './Breadcrumb';
import { crumbSwitcherTriggerProps } from './crumb-switcher';
import { IconCircleCheck } from '@/ds/icons/central/IconCircleCheck';
import { IconLoadingCircle } from '@/ds/icons/central/IconLoadingCircle';

const meta: Meta<typeof Breadcrumb> = {
  title: 'Design System/Navigation/Breadcrumb',
  component: Breadcrumb,
  parameters: {
    layout: 'centered',
  },
};

export default meta;
type Story = StoryObj<typeof Breadcrumb>;

export const Default: Story = {
  render: () => (
    <Breadcrumb label="Navigation">
      <Crumb as="a" to="/home">
        Home
      </Crumb>
      <Crumb as="a" to="/products">
        Products
      </Crumb>
      <Crumb as="span" to="/products/item" isCurrent>
        Item Details
      </Crumb>
    </Breadcrumb>
  ),
};

export const TwoLevels: Story = {
  render: () => (
    <Breadcrumb label="Navigation">
      <Crumb as="a" to="/dashboard">
        Dashboard
      </Crumb>
      <Crumb as="span" to="/dashboard/settings" isCurrent>
        Settings
      </Crumb>
    </Breadcrumb>
  ),
};

export const ManyLevels: Story = {
  render: () => (
    <Breadcrumb label="Navigation">
      <Crumb as="a" to="/home">
        Home
      </Crumb>
      <Crumb as="a" to="/workspace">
        Workspace
      </Crumb>
      <Crumb as="a" to="/workspace/projects">
        Projects
      </Crumb>
      <Crumb as="a" to="/workspace/projects/mastra">
        Mastra
      </Crumb>
      <Crumb as="span" to="/workspace/projects/mastra/agents" isCurrent>
        Agents
      </Crumb>
    </Breadcrumb>
  ),
};

const agents = [
  { label: 'Weather agent', value: 'weather' },
  { label: 'Support agent', value: 'support' },
  { label: 'Research agent', value: 'research' },
];

/** Icon-only switcher, as used in the `switcher` slot of every entity crumb. */
const AgentSwitcher = ({ disabled }: { disabled?: boolean }) => (
  <Combobox
    options={agents}
    value="weather"
    {...crumbSwitcherTriggerProps}
    disabled={disabled}
    aria-label="Switch agent"
  />
);

export const WithSwitcher: Story = {
  render: () => (
    <Breadcrumb label="Navigation">
      <Crumb as="a" to="/agents" icon={<AgentIcon />}>
        Agents
      </Crumb>
      <Crumb as="span" isCurrent switcher={<AgentSwitcher />}>
        Weather agent
      </Crumb>
    </Breadcrumb>
  ),
};

export const SingleItem: Story = {
  render: () => (
    <Breadcrumb label="Navigation">
      <Crumb as="span" to="/dashboard" isCurrent>
        Dashboard
      </Crumb>
    </Breadcrumb>
  ),
};

/** A clamped label must ellipsize, not cut mid-glyph, and keep its descenders. */
export const TruncatedLabel: Story = {
  render: () => (
    <Breadcrumb label="Navigation">
      <Crumb as="a" to="/workspaces" icon={<WorkspacesIcon />}>
        Staging deployment registry for the european weather forecasting platform
      </Crumb>
      <Crumb as="span" to="/workspaces/playground" isCurrent>
        Agent playground copy with a deliberately long name that overflows the current crumb budget
      </Crumb>
    </Breadcrumb>
  ),
};

const Usage = ({ title, children }: { title: string; children: ReactNode }) => (
  <div className="flex flex-col gap-1">
    <Txt variant="meta" tone="muted">
      {title}
    </Txt>
    <Header clip className="h-10 min-h-10 w-220">
      <Breadcrumb label="Breadcrumb" className="flex-1">
        {children}
      </Breadcrumb>
    </Header>
  </div>
);

/**
 * Every real breadcrumb shape used in Studio, rendered inside the same `Header`
 * chrome as `RouteHeader`. A crumb is a current `span` or a link, optionally with
 * an icon-only `switcher` (the whole crumb opens it when current) or an `action`.
 */
export const AllAppUsages: Story = {
  parameters: { layout: 'padded' },
  render: () => (
    <div className="flex flex-col gap-6">
      <Usage title="1. Root page — single current crumb">
        <Crumb as="span" isCurrent icon={<AgentIcon />}>
          Agents
        </Crumb>
      </Usage>

      <Usage title="2. Nav link + current label (Templates, Integrations, Create new dataset)">
        <Crumb as="a" to="/datasets" icon={<DatasetsIcon />}>
          Datasets
        </Crumb>
        <Crumb as="span" isCurrent>
          Create new dataset
        </Crumb>
      </Usage>

      <Usage title="3. Entity page — the whole current crumb opens the switcher (Agent, Tool, Workflow, Scorer, Processor, MCP, Dataset)">
        <Crumb as="a" to="/agents" icon={<AgentIcon />}>
          Agents
        </Crumb>
        <Crumb as="span" isCurrent switcher={<AgentSwitcher />}>
          Weather agent
        </Crumb>
      </Usage>

      <Usage title="4. Entity link + switcher → leaf (Agent → tool, Workflow → run, Dataset → item, MCP → tool)">
        <Crumb as="a" to="/agents" icon={<AgentIcon />}>
          Agents
        </Crumb>
        <Crumb as="a" to="/agents/weather" switcher={<AgentSwitcher />}>
          Weather agent
        </Crumb>
        <Crumb as="span" isCurrent>
          get-forecast
        </Crumb>
      </Usage>

      <Usage title="5. Status icon + label (Experiment) — current and link">
        <Crumb as="a" to="/experiments" icon={<DatasetsIcon />}>
          Experiments
        </Crumb>
        <Crumb as="a" to="/experiments/nightly" icon={<IconCircleCheck tone="success" />}>
          Nightly regression
        </Crumb>
        <Crumb as="span" isCurrent icon={<IconLoadingCircle spin />}>
          item-0042
        </Crumb>
      </Usage>

      <Usage title="6. Truncated id + copy action (Workflow run)">
        <Crumb as="a" to="/workflows" icon={<WorkflowIcon />}>
          Workflows
        </Crumb>
        <Crumb as="a" to="/workflows/weather" switcher={<AgentSwitcher />}>
          Weather workflow
        </Crumb>
        <Crumb
          as="span"
          isCurrent

          action={
            <CopyButton
              content="8f3c2a1b-1d2e-4c5f-9a7b-3e6d8c0f1a2b"
              tooltip="Copy run id"
              variant="ghost"
              size="icon-sm"
            />
          }
        >
          8f3c2a1b
        </Crumb>
      </Usage>

      <Usage title="7. Loading (Prompt block, Stored scorer, Agent builder title)">
        <Crumb as="a" to="/agent-builder/agents">
          Agent list
        </Crumb>
        <Crumb as="span" isCurrent isLoading />
      </Usage>

      <Usage title="7b. Entity loading — the switcher is disabled, so the crumb stays a plain label">
        <Crumb as="a" to="/agents" icon={<AgentIcon />}>
          Agents
        </Crumb>
        <Crumb as="span" isCurrent isLoading switcher={<AgentSwitcher disabled />} />
      </Usage>

      <Usage title="8. Long labels — built-in truncation (12rem nav / 20rem current), with and without action">
        <Crumb as="a" to="/agents" icon={<AgentIcon />}>
          A very long navigation label that should truncate at twelve rem
        </Crumb>
        <Crumb as="a" to="/agents/x" switcher={<AgentSwitcher />}>
          A very long entity name that should truncate at twelve rem while keeping the chevron
        </Crumb>
        <Crumb as="span" isCurrent>
          A very long current label that should truncate at twenty rem and keep its ellipsis visible
        </Crumb>
      </Usage>

      <Usage title="9. Name and chevron as one button — the whole crumb opens a menu (an organization switcher)">
        <Crumb as="button">
          Acme Organization
          <CrumbChevron />
        </Crumb>
        <Crumb as="span" isCurrent>
          Overview
        </Crumb>
      </Usage>
    </div>
  ),
};

/**
 * A span crumb, a link crumb, a link + switcher, a ghost/sm `Button` and a ghost
 * icon-sm `Button` side by side: crumbs are 24px and squarish, centered on the 28px controls' row,
 * with the same hover colors.
 */
export const ControlAlignment: Story = {
  render: () => (
    <div className="flex items-center gap-1 rounded-lg bg-background p-2">
      <Breadcrumb label="Breadcrumb">
        <Crumb as="span" isCurrent>
          Span
        </Crumb>
      </Breadcrumb>
      <Breadcrumb label="Breadcrumb">
        <Crumb as="a" to="/link">
          Link
        </Crumb>
      </Breadcrumb>
      <Breadcrumb label="Breadcrumb">
        <Crumb as="a" to="/agents/weather" switcher={<AgentSwitcher />}>
          Link + switcher
        </Crumb>
      </Breadcrumb>
      <Button variant="ghost" size="sm">
        Button ghost sm
      </Button>
      <Button variant="ghost" size="icon-sm" aria-label="Icon button">
        <Icon>
          <AgentIcon />
        </Icon>
      </Button>
    </div>
  ),
};
