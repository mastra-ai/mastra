import type { Meta, StoryObj } from '@storybook/react-vite';
import { Badge } from './Badge';
import type { BadgeProps } from './Badge';
import { Txt } from '@/ds/components/Txt';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconCircleInfo } from '@/ds/icons/central/IconCircleInfo';
import { IconExclamationCircle } from '@/ds/icons/central/IconExclamationCircle';
import { IconExclamationTriangle } from '@/ds/icons/central/IconExclamationTriangle';
import { IconFileText } from '@/ds/icons/central/IconFileText';
import { IconImages1 } from '@/ds/icons/central/IconImages1';
import { IconTag } from '@/ds/icons/central/IconTag';
import { cn } from '@/lib/utils';

const meta = {
  title: 'Design System/Elements/Badge',
  component: Badge,
  parameters: {
    layout: 'centered',
  },
} satisfies Meta<typeof Badge>;

export default meta;
type Story = StoryObj<typeof meta>;
type ComparisonBadge = BadgeProps & { children: string };

const comparisonTones = [
  { variant: 'neutral', children: 'Draft' },
  { variant: 'success', children: 'Published' },
  { variant: 'destructive', children: 'Failed' },
  { variant: 'info', children: 'Email' },
  { variant: 'warning', children: 'Pending' },
  { variant: 'purple', children: 'Template' },
  { variant: 'orange', children: 'Component' },
  { variant: 'cyan', children: 'Workflow' },
  { variant: 'pink', children: 'Evaluation' },
] satisfies ComparisonBadge[];

const comparisonGroups = [
  {
    label: 'Colors',
    surfaceClassName: '',
    badges: comparisonTones,
  },
  {
    label: 'With icons',
    surfaceClassName: '',
    badges: [
      { variant: 'warning', children: 'Health & wellness', icon: <IconTag /> },
      { children: 'SKILL.md, +1', icon: <IconFileText /> },
      { variant: 'orange', children: 'Image lab', icon: <IconImages1 /> },
    ],
  },
  {
    label: 'On a raised surface',
    surfaceClassName: 'bg-card rounded-md p-4',
    badges: [
      { variant: 'success', children: 'Connected', indicator: 'dot' },
      { variant: 'info', children: 'Running', indicator: 'dot' },
      { children: 'Draft' },
    ],
  },
] satisfies {
  label: string;
  surfaceClassName: string;
  badges: ComparisonBadge[];
}[];

export const StyleComparison: Story = {
  parameters: {
    layout: 'padded',
  },
  render: () => (
    <div className="mx-auto grid w-full max-w-3xl items-start gap-8 py-4 md:grid-cols-2">
      {comparisonGroups.map(group => (
        <section key={group.label} className="flex min-w-0 flex-col gap-4 md:first:col-span-2">
          <h2 className="text-subheading text-foreground">{group.label}</h2>
          <div className={cn('flex flex-wrap items-center gap-2', group.surfaceClassName)}>
            {group.badges.map(badge => (
              <Badge key={badge.children} {...badge} emphasis="subtle" />
            ))}
          </div>
        </section>
      ))}
    </div>
  ),
};

export const Matrix: Story = {
  render: () => (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="neutral">Neutral</Badge>
        <Badge variant="success">Success</Badge>
        <Badge variant="destructive">Destructive</Badge>
        <Badge variant="info">Info</Badge>
        <Badge variant="warning">Warning</Badge>
        <Badge variant="purple">Purple</Badge>
        <Badge variant="orange">Orange</Badge>
        <Badge variant="cyan">Cyan</Badge>
        <Badge variant="pink">Pink</Badge>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="neutral" icon={<IconTag />}>
          Neutral
        </Badge>
        <Badge variant="success" icon={<IconCheckmark2Medium />}>
          Success
        </Badge>
        <Badge variant="destructive" icon={<IconExclamationCircle />}>
          Destructive
        </Badge>
        <Badge variant="info" icon={<IconCircleInfo />}>
          Info
        </Badge>
        <Badge variant="warning" icon={<IconExclamationTriangle />}>
          Warning
        </Badge>
        <Badge variant="purple" icon={<IconTag />}>
          Purple
        </Badge>
      </div>
    </div>
  ),
};

export const Emphasis: Story = {
  render: () => (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge>Neutral</Badge>
        <Badge emphasis="subtle">Neutral subtle</Badge>
        <Badge variant="success">Success</Badge>
        <Badge variant="success" emphasis="subtle">
          Success subtle
        </Badge>
        <Badge variant="purple">Purple</Badge>
        <Badge variant="purple" emphasis="subtle">
          Purple subtle
        </Badge>
        <Badge variant="cyan">Cyan</Badge>
        <Badge variant="cyan" emphasis="subtle">
          Cyan subtle
        </Badge>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Badge emphasis="outline">Neutral outline</Badge>
        <Badge variant="success" emphasis="outline">
          Success outline
        </Badge>
        <Badge variant="purple" emphasis="outline">
          Purple outline
        </Badge>
      </div>
    </div>
  ),
};

/** `pill` for a count, a place or a label chip; `dotColor` paints a label's own colour, here a user-picked hex. */
export const ShapeAndDot: Story = {
  render: () => (
    <div className="flex flex-wrap items-center gap-2">
      <Badge size="xs" emphasis="subtle" shape="pill" numeric>
        3
      </Badge>
      <Badge size="xs" emphasis="subtle" shape="pill" numeric>
        2/5
      </Badge>
      <Badge shape="pill" numeric>
        4/10
      </Badge>
      <Badge size="sm" emphasis="outline" shape="pill">
        review
      </Badge>
      <Badge size="sm" emphasis="outline" shape="pill" indicator="dot" dotColor="#e5484d">
        bug
      </Badge>
      <Badge size="sm" emphasis="outline" shape="pill" indicator="dot" dotColor="#7c66dc">
        design-system
      </Badge>
    </div>
  ),
};

export const Sizes: Story = {
  render: () => (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <span className="w-8 text-caption text-muted-foreground">md</span>
        <Badge size="md">Neutral</Badge>
        <Badge size="md" icon={<IconTag />}>
          With icon
        </Badge>
      </div>
      <div className="flex items-center gap-2">
        <span className="w-8 text-caption text-muted-foreground">sm</span>
        <Badge size="sm">Neutral</Badge>
        <Badge size="sm" icon={<IconTag />}>
          With icon
        </Badge>
      </div>
      <div className="flex items-center gap-2">
        <span className="w-8 text-caption text-muted-foreground">xs</span>
        <Badge size="xs">Neutral</Badge>
        <Badge size="xs" icon={<IconTag />}>
          With icon
        </Badge>
      </div>
    </div>
  ),
};

/**
 * `numeric` holds figures still as they change, `wrap` lets a long value break onto more lines, and `interactive`
 * tints the badge on hover when it is the face of a control. A badge keeps its own case inside an uppercase heading.
 */
export const Behaviours: Story = {
  render: () => (
    <div className="flex w-64 flex-col items-start gap-3">
      <div className="flex gap-2">
        <Badge size="sm" numeric>
          v11
        </Badge>
        <Badge size="sm" numeric>
          v88
        </Badge>
      </div>
      <Badge wrap indicator="dot" className="min-w-0">
        {'{"lastMessages":20,"semanticRecall":{"topK":3,"messageRange":2},"workingMemory":true}'}
      </Badge>
      <button type="button" className="flex rounded-[7px]">
        <Badge variant="neutral" emphasis="subtle" size="sm" interactive>
          Signal id 7f3a2c
        </Badge>
      </button>
      <Txt as="h3" variant="eyebrow" tone="muted">
        Anthropic{' '}
        <Badge variant="success" size="xs">
          Recommended
        </Badge>
      </Txt>
    </div>
  ),
};
