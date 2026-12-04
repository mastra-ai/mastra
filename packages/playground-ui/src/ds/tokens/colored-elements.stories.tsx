import type { Meta, StoryObj } from '@storybook/react-vite';
import { Avatar } from '../components/Avatar';
import { Badge } from '../components/Badge';
import type { BadgeVariant } from '../components/Badge';
import { Field, FieldError, FieldLabel } from '../components/Field';
import { Input } from '../components/Input/input';
import { Notice } from '../components/Notice';
import { ProductAvatar } from '../components/ProductAvatar';
import type { Product } from '../components/ProductAvatar/product-identity';
import { FoundationPage, FoundationSection } from './foundations-layout';

const meta: Meta = {
  title: 'Design System/Foundations/Colored elements',
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          'Every element that carries a status or hue color, on one page: notices, badges, a field error and product avatars. Switch the theme to review both.',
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

const badgeLabel = (variant: BadgeVariant) => variant.charAt(0).toUpperCase() + variant.slice(1);

export const AllColoredElements: Story = {
  render: () => (
    <FoundationPage
      eyebrow="Foundations"
      title="Colored elements"
      description="Notices, badges, a field error and product avatars: everything that wears a status or hue color."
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
    </FoundationPage>
  ),
};
