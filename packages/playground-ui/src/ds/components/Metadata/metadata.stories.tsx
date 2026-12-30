import type { Meta, StoryObj } from '@storybook/react-vite';
import { Metadata } from './metadata';
import { Badge } from '@/ds/components/Badge';
import { Txt } from '@/ds/components/Txt';
import { IconClock } from '@/ds/icons/central/IconClock';
import { IconUser } from '@/ds/icons/central/IconUser';

const meta: Meta<typeof Metadata> = {
  title: 'Design System/Layout/Metadata',
  component: Metadata,
  parameters: { layout: 'centered' },
};

export default meta;
type Story = StoryObj<typeof Metadata>;

export const Issue: Story = {
  render: () => (
    <Txt as="span" variant="caption" tone="muted">
      <Metadata>
        <Metadata.Item>#42</Metadata.Item>
        <Metadata.Item>
          <IconUser size={12} aria-hidden /> damien
        </Metadata.Item>
        <Metadata.Item>
          <IconClock size={12} aria-hidden /> 3 hours ago
        </Metadata.Item>
      </Metadata>
    </Txt>
  ),
};

export const Version: Story = {
  render: () => (
    <Metadata>
      <Metadata.Item>
        <Txt as="span" variant="label">
          v8
        </Txt>
      </Metadata.Item>
      <Metadata.Item>
        <Txt as="span" variant="caption" tone="muted">
          Nov 3, 2026, 10:24 AM
        </Txt>
      </Metadata.Item>
      <Metadata.Item>
        <Txt as="span" variant="caption" tone="muted">
          (current)
        </Txt>
      </Metadata.Item>
    </Metadata>
  ),
};

export const Narrow: Story = {
  render: () => (
    <div className="max-w-60">
      <Metadata>
        <Metadata.Item>
          <Txt as="span" variant="label">
            Production
          </Txt>
        </Metadata.Item>
        <Metadata.Item>
          <Badge variant="success" size="xs">
            Connected
          </Badge>
        </Metadata.Item>
        <Metadata.Item>
          <Txt as="span" variant="caption" tone="muted" truncate>
            damien-schneider-platform-infrastructure-and-customer-support
          </Txt>
        </Metadata.Item>
      </Metadata>
    </div>
  ),
};

/**
 * An item takes a `tone` for a failed state. `numeric` keeps counts and durations still as they tick, and
 * `align="center"` centers wrapped lines under a centered title.
 */
export const StatusAndProgress: Story = {
  render: () => (
    <div className="flex w-60 flex-col items-center gap-4">
      <Txt as="span" variant="caption" tone="muted">
        <Metadata>
          <Metadata.Item>acme-workspace</Metadata.Item>
          <Metadata.Item tone="destructive">Reconnect needed</Metadata.Item>
        </Metadata>
      </Txt>
      <Txt as="span" variant="caption" tone="muted">
        <Metadata align="center" numeric>
          <Metadata.Item>18 / 240 items finished</Metadata.Item>
          <Metadata.Item>1m 12s elapsed</Metadata.Item>
        </Metadata>
      </Txt>
    </div>
  ),
};

export const SingleLine: Story = {
  render: () => (
    <div className="flex w-72 max-w-full min-w-0 flex-col">
      <Txt as="span" variant="meta" tone="muted">
        <Metadata singleLine>
          <Metadata.Item className="shrink-0">#42</Metadata.Item>
          <Metadata.Item>CustomerSupportSubscriptionRefundPolicyV2026InternationalEnterprise</Metadata.Item>
          <Metadata.Item className="shrink-0">3 hours ago</Metadata.Item>
        </Metadata>
      </Txt>
    </div>
  ),
};
