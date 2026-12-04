import type { Meta, StoryObj } from '@storybook/react-vite';
import { PageHeader } from './page-header';
import { Badge } from '@/ds/components/Badge';
import { Button } from '@/ds/components/Button';
import { IconArrowLeft } from '@/ds/icons/central/IconArrowLeft';
import { IconRobot } from '@/ds/icons/central/IconRobot';

function StoryFrame({ children }: { children: React.ReactNode }) {
  return <div className="w-[min(42rem,calc(100vw-7rem))] py-10">{children}</div>;
}

type PageHeaderStoryProps = {
  description: string;
  isLoading: boolean;
  metaBeside: boolean;
  showAction: boolean;
  showDescription: boolean;
  showIcon: boolean;
  showMeta: boolean;
  showTitle: boolean;
  title: string;
};

function PageHeaderStory({
  description,
  isLoading,
  metaBeside,
  showAction,
  showDescription,
  showIcon,
  showMeta,
  showTitle,
  title,
}: PageHeaderStoryProps) {
  return (
    <StoryFrame>
      <PageHeader>
        {showIcon && (
          <PageHeader.Icon>
            <IconRobot />
          </PageHeader.Icon>
        )}
        {showTitle && <PageHeader.Title isLoading={isLoading}>{title}</PageHeader.Title>}
        {showMeta && (
          <PageHeader.Meta beside={metaBeside}>
            <Badge variant="success">Active</Badge>
            {!metaBeside && <span className="font-mono text-meta text-placeholder">agent_8f3a91b2</span>}
          </PageHeader.Meta>
        )}
        {showDescription && <PageHeader.Description isLoading={isLoading}>{description}</PageHeader.Description>}
        {showAction && (
          <PageHeader.Action>
            <Button size="sm">Edit agent</Button>
          </PageHeader.Action>
        )}
      </PageHeader>
    </StoryFrame>
  );
}

const meta = {
  title: 'Design System/Layout/PageHeader',
  component: PageHeaderStory,
  tags: ['autodocs'],
  parameters: {
    layout: 'centered',
    docs: {
      description: {
        component: [
          'PageHeader groups a page title, description, metadata and actions. `spacing="default"` is the default and keeps the existing padding and normal-flow eyebrow layout.',
          'Use `spacing="breathing"` only on a specific page-level header in a bar-less PageLayout when that page should align with related pages that have a breadcrumb or header-actions bar. A missing bar alone does not require breathing spacing.',
          'Breathing spacing reserves 40px above the heading. An optional PageHeader.Eyebrow sits inside that band, so adding or removing it does not move the title.',
          'Keep the default when PageLayout renders a bar, in compact toolbars or action rows such as agent-builder lists, or when the surrounding layout already supplies the top space. Breathing spacing does not detect a bar or turn itself off when one appears; the caller owns that choice. Do not make it a global default or use it for general section spacing.',
          'See Layout/PageLayout → Top Bar Spacing Comparison for the intended alignment and the unchanged bar-less default.',
        ].join('\n\n'),
      },
    },
  },
  args: {
    description: 'Searches trusted sources and writes cited summaries.',
    isLoading: false,
    metaBeside: false,
    showAction: true,
    showDescription: true,
    showIcon: false,
    showMeta: false,
    showTitle: true,
    title: 'Research agent',
  },
  argTypes: {
    title: { control: 'text' },
    description: { control: 'text' },
    metaBeside: { control: 'boolean' },
    isLoading: { control: 'boolean' },
    showIcon: { control: 'boolean' },
    showTitle: { control: 'boolean' },
    showMeta: { control: 'boolean' },
    showDescription: { control: 'boolean' },
    showAction: { control: 'boolean' },
  },
} satisfies Meta<typeof PageHeaderStory>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const AllSlots: Story = {
  args: {
    showIcon: true,
    showMeta: true,
  },
};

export const MetaBeside: Story = {
  render: () => (
    <StoryFrame>
      <PageHeader>
        <PageHeader.Title>production</PageHeader.Title>
        <PageHeader.Meta beside>
          <Badge variant="success">Live</Badge>
        </PageHeader.Meta>
        <PageHeader.Action>
          <Button size="sm">Settings</Button>
        </PageHeader.Action>
        <PageHeader.Description>Runtime configuration for the production environment.</PageHeader.Description>
      </PageHeader>
    </StoryFrame>
  ),
};

export const MetaBesideLargeIcon: Story = {
  render: () => (
    <StoryFrame>
      <PageHeader>
        <PageHeader.Icon>
          <span className="grid size-8 place-items-center">
            <IconRobot />
          </span>
        </PageHeader.Icon>
        <PageHeader.Title>Frontend Notion</PageHeader.Title>
        <PageHeader.Meta beside>
          <Badge variant="green" emphasis="subtle" size="sm">
            Active
          </Badge>
        </PageHeader.Meta>
      </PageHeader>
    </StoryFrame>
  ),
};

export const EyebrowBackLink: Story = {
  render: () => (
    <StoryFrame>
      <PageHeader>
        <PageHeader.Eyebrow>
          <a href="#alerts">
            <IconArrowLeft aria-hidden />
            Back to alerts
          </a>
        </PageHeader.Eyebrow>
        <PageHeader.Title>Create alert</PageHeader.Title>
        <PageHeader.Action>
          <Button size="sm">Save draft</Button>
        </PageHeader.Action>
      </PageHeader>
    </StoryFrame>
  ),
};

export const EverySlotWrapping: Story = {
  render: () => (
    <div className="w-80 py-10">
      <PageHeader>
        <PageHeader.Eyebrow>
          <a href="#agents">
            <IconArrowLeft aria-hidden />
            Back to agents
          </a>
        </PageHeader.Eyebrow>
        <PageHeader.Icon>
          <IconRobot />
        </PageHeader.Icon>
        <PageHeader.Title>Customer support escalation agent</PageHeader.Title>
        <PageHeader.Meta beside>
          <Badge variant="green">Live</Badge>
        </PageHeader.Meta>
        <PageHeader.Description>Routes urgent tickets to the on-call team.</PageHeader.Description>
        <PageHeader.Action>
          <Button size="sm">Edit</Button>
        </PageHeader.Action>
      </PageHeader>
    </div>
  ),
};

export const MetaBoth: Story = {
  render: () => (
    <StoryFrame>
      <PageHeader>
        <PageHeader.Title>production</PageHeader.Title>
        <PageHeader.Meta beside>
          <Badge variant="success">Live</Badge>
        </PageHeader.Meta>
        <PageHeader.Meta>
          <span className="font-mono text-meta text-placeholder">env_01j9</span>
        </PageHeader.Meta>
        <PageHeader.Action>
          <Button size="sm">Settings</Button>
        </PageHeader.Action>
      </PageHeader>
    </StoryFrame>
  ),
};

export const MetaText: Story = {
  render: () => (
    <StoryFrame>
      <PageHeader>
        <PageHeader.Title>production</PageHeader.Title>
        <PageHeader.Meta beside>Updated 2 hours ago</PageHeader.Meta>
        <PageHeader.Description>Runtime configuration for the production environment.</PageHeader.Description>
      </PageHeader>
    </StoryFrame>
  ),
};

export const IconOnly: Story = {
  render: () => (
    <StoryFrame>
      <PageHeader>
        <PageHeader.Icon>
          <IconRobot />
        </PageHeader.Icon>
      </PageHeader>
    </StoryFrame>
  ),
};

export const TitleOnly: Story = {
  render: () => (
    <StoryFrame>
      <PageHeader>
        <PageHeader.Title>Title only</PageHeader.Title>
      </PageHeader>
    </StoryFrame>
  ),
};

export const MetaOnly: Story = {
  render: () => (
    <StoryFrame>
      <PageHeader>
        <PageHeader.Meta>
          <Badge variant="success">Meta only</Badge>
        </PageHeader.Meta>
      </PageHeader>
    </StoryFrame>
  ),
};

export const DescriptionOnly: Story = {
  render: () => (
    <StoryFrame>
      <PageHeader>
        <PageHeader.Description>Description only</PageHeader.Description>
      </PageHeader>
    </StoryFrame>
  ),
};

export const ActionOnly: Story = {
  render: () => (
    <StoryFrame>
      <PageHeader>
        <PageHeader.Action>
          <Button size="sm">Action only</Button>
        </PageHeader.Action>
      </PageHeader>
    </StoryFrame>
  ),
};

export const LargeAction: Story = {
  render: () => (
    <StoryFrame>
      <PageHeader>
        <PageHeader.Title>API Keys</PageHeader.Title>
        <PageHeader.Action>
          <Button variant="primary" size="lg">
            Create API key
          </Button>
        </PageHeader.Action>
      </PageHeader>
    </StoryFrame>
  ),
};

export const TallAction: Story = {
  render: () => (
    <div className="grid w-[min(42rem,calc(100vw-7rem))] gap-6 py-10">
      <PageHeader>
        <PageHeader.Title>Environment variables</PageHeader.Title>
      </PageHeader>
      <PageHeader>
        <PageHeader.Title>Environments</PageHeader.Title>
        <PageHeader.Action>
          <div className="flex flex-col gap-2">
            <Button size="sm">Create environment</Button>
            <Button size="sm">Import</Button>
          </div>
        </PageHeader.Action>
      </PageHeader>
    </div>
  ),
};

export const Loading: Story = {
  render: () => (
    <StoryFrame>
      <PageHeader className="overflow-x-auto">
        <PageHeader.Title isLoading />
        <PageHeader.Description isLoading />
      </PageHeader>
    </StoryFrame>
  ),
};

export const Empty: Story = {
  render: () => (
    <StoryFrame>
      <PageHeader />
    </StoryFrame>
  ),
};
