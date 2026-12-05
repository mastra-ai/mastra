import type { Meta, StoryObj } from '@storybook/react-vite';
import { Avatar } from '../components/Avatar';
import { Badge } from '../components/Badge';
import type { BadgeVariant } from '../components/Badge';
import { CodeBlock } from '../components/CodeBlock';
import { ComposerToneLabel } from '../components/Composer';
import { Field, FieldError, FieldLabel } from '../components/Field';
import { Input } from '../components/Input/input';
import { percentileSeries, requestsByHour } from '../components/MetricsCard/metrics-story-data';
import { MetricsLineChart } from '../components/MetricsLineChart/metrics-line-chart';
import { MetricsStackedBarChart } from '../components/MetricsStackedBarChart/metrics-stacked-bar-chart';
import { Notice } from '../components/Notice';
import { ProductAvatar } from '../components/ProductAvatar';
import type { Product } from '../components/ProductAvatar/product-identity';
import { PullRequestIcon } from '../components/PullRequestIcon/pull-request-icon';
import { FoundationPage, FoundationSection } from './foundations-layout';

const meta: Meta = {
  title: 'Design System/Foundations/Colored elements',
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          'Every element that carries a status or hue color, on one page: notices, badges, a field error, product avatars, charts, code highlighting and accents. Switch the theme to review both.',
      },
    },
  },
};

export default meta;
type Story = StoryObj;

const badgeVariants: BadgeVariant[] = [
  'neutral',
  'success',
  'destructive',
  'info',
  'warning',
  'purple',
  'orange',
  'cyan',
  'pink',
];
const statusBadges: BadgeVariant[] = ['success', 'destructive', 'info', 'warning'];

const products: Product[] = ['studio', 'server', 'observability', 'factory', 'workers', 'persistent-server'];

const modelCost = Array.from({ length: 10 }, (_, i) => ({
  time: `Nov ${20 + i}`,
  gpt: 12 + ((i * 7) % 9),
  claude: 9 + ((i * 5) % 8),
  gemini: 5 + ((i * 3) % 6),
  llama: 3 + ((i * 11) % 5),
}));

const modelSeries = [
  { dataKey: 'gpt', label: 'openai/gpt-5.1', color: 'var(--chart-purple)' },
  { dataKey: 'claude', label: 'anthropic/claude-sonnet-5-5', color: 'var(--chart-orange)' },
  { dataKey: 'gemini', label: 'google/gemini-3-pro', color: 'var(--chart-cyan)' },
  { dataKey: 'llama', label: 'meta/llama-4', color: 'var(--chart-pink)' },
];

const sampleCode = `import { Agent } from '@mastra/core/agent';

// Docs: https://mastra.ai/docs
export const supportAgent = new Agent({
  name: 'Support Agent',
  instructions: 'Answer billing questions.',
});`;

const badgeLabel = (variant: BadgeVariant) => variant.charAt(0).toUpperCase() + variant.slice(1);

export const AllColoredElements: Story = {
  render: () => (
    <FoundationPage
      eyebrow="Foundations"
      title="Colored elements"
      description="Notices, badges, a field error, product avatars, charts, code highlighting and accents: everything that wears a status or hue color."
    >
      <FoundationSection
        label="Notices"
        description="A soft tint of the tone with neutral text; the icon carries the color."
      >
        <div className="flex max-w-2xl flex-col gap-2">
          <Notice variant="info" title="New region available">
            <Notice.Message>Deploy to eu-central-1 from the environment settings.</Notice.Message>
          </Notice>
          <Notice variant="success" title="Deploy succeeded">
            <Notice.Message>support-agent is live on production.</Notice.Message>
          </Notice>
          <Notice variant="warning" title="Credentials expire in 3 days">
            <Notice.Message>Rotate them to keep the database reachable.</Notice.Message>
          </Notice>
          <Notice variant="destructive" title="Deploy failed">
            <Notice.Message>Build step exited with code 1. Check the logs for details.</Notice.Message>
          </Notice>
          <Notice variant="note" title="Read-only">
            <Notice.Message>Tools on this agent are defined in code.</Notice.Message>
          </Notice>
        </div>
      </FoundationSection>

      <FoundationSection
        label="Badges"
        description="Subtle and strong fills, with colored text, for every status and hue."
      >
        <div className="flex flex-col gap-3">
          {(['subtle', 'strong'] as const).map(emphasis => (
            <div key={emphasis} className="flex flex-wrap items-center gap-2">
              {badgeVariants.map(variant => (
                <Badge key={variant} variant={variant} emphasis={emphasis}>
                  {badgeLabel(variant)}
                </Badge>
              ))}
              {statusBadges.map(variant => (
                <Badge key={`${variant}-dot`} variant={variant} emphasis={emphasis} indicator="dot">
                  {badgeLabel(variant)}
                </Badge>
              ))}
            </div>
          ))}
        </div>
      </FoundationSection>

      <FoundationSection label="Field error" description="The rim and the message take the destructive color.">
        <div className="max-w-sm">
          <Field invalid>
            <FieldLabel required>Webhook URL</FieldLabel>
            <Input defaultValue="htp://hooks.example" />
            <FieldError>Enter a URL that starts with https://</FieldError>
          </Field>
        </div>
      </FoundationSection>

      <FoundationSection label="Product avatars" description="Each product on a tint of its hue, at three sizes.">
        <div className="flex flex-col gap-4">
          {(['sm', 'md', 'lg'] as const).map(size => (
            <Avatar.Group key={size} size={size}>
              {products.map(product => (
                <ProductAvatar key={product} product={product} />
              ))}
            </Avatar.Group>
          ))}
        </div>
      </FoundationSection>

      <FoundationSection
        label="Charts"
        description="Categorical chart colors and the sequential scale draw from the same ramps."
      >
        <div className="flex flex-col gap-6">
          <MetricsStackedBarChart data={modelCost} series={modelSeries} height={200} />
          <MetricsLineChart data={requestsByHour} series={percentileSeries} height={200} />
        </div>
      </FoundationSection>

      <FoundationSection label="Code highlighting" description="Syntax names and links use the cyan and blue ramps.">
        <div className="max-w-2xl">
          <CodeBlock code={sampleCode} lang="ts" />
        </div>
      </FoundationSection>

      <FoundationSection label="Accents" description="Mode labels and status icons that take a ramp step directly.">
        <div className="flex items-center gap-6 text-body-sm">
          <ComposerToneLabel tone="green">Build</ComposerToneLabel>
          <ComposerToneLabel tone="purple">Plan</ComposerToneLabel>
          <ComposerToneLabel tone="orange">Fast</ComposerToneLabel>
          <span className="flex items-center gap-2 text-muted-foreground">
            <PullRequestIcon status="merged" role="img" aria-label="Merged pull request" /> Merged
          </span>
        </div>
      </FoundationSection>
    </FoundationPage>
  ),
};
