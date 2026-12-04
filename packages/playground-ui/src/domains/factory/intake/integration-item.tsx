import type { ComponentProps, ReactNode } from 'react';
import { SettingsIntegrationIcon } from './integration-icon';
import { Metadata } from '@/ds/components/Metadata';
import { Skeleton } from '@/ds/components/Skeleton';
import { SettingsItem, SettingsItemIcon } from '@/ds/new/settings';

import type { SettingsItemProps } from '@/ds/new/settings';
import { cn } from '@/lib/utils';

export type IntegrationProvider = ComponentProps<typeof SettingsIntegrationIcon>['provider'];

export function IntegrationItemIcon({ provider }: { provider: IntegrationProvider }) {
  return (
    <SettingsItemIcon>
      <SettingsIntegrationIcon provider={provider} />
    </SettingsItemIcon>
  );
}

/** One connection in a settings list: the integration's logo and name, a line about it, and its actions. */
export function IntegrationItem({
  provider,
  name,
  description,
  error,
  ...props
}: Omit<SettingsItemProps, 'media' | 'title'> & {
  provider: IntegrationProvider;
  name: ReactNode;
  /** Shown in place of (or after) the description, in the destructive tone. */
  error?: ReactNode;
}) {
  return (
    <SettingsItem
      media={<IntegrationItemIcon provider={provider} />}
      title={name}
      description={error ? <IntegrationError description={description} error={error} /> : description}
      {...props}
    />
  );
}

/** The description followed by the error, in the destructive tone. */
function IntegrationError({ description, error }: { description: ReactNode; error: ReactNode }) {
  return (
    <Metadata>
      {description != null && <Metadata.Item>{description}</Metadata.Item>}
      <Metadata.Item className="text-destructive-foreground">{error}</Metadata.Item>
    </Metadata>
  );
}

/**
 * A connection's row while its status loads: the integration's logo and name are known, so they show; its actions
 * hold their places. `actions` gives each button's width, as the provider's row draws them (one Connect by default).
 */
export function IntegrationItemSkeleton({
  provider,
  name,
  actions = DEFAULT_ACTIONS,
}: {
  provider: IntegrationProvider;
  name: string;
  actions?: readonly string[];
}) {
  return (
    <IntegrationItem role="status" aria-label={`Loading ${name} connection`} provider={provider} name={name}>
      {actions.map((width, index) => (
        <Skeleton key={index} aria-hidden className={cn('h-control-sm rounded-full', width)} />
      ))}
    </IntegrationItem>
  );
}

const DEFAULT_ACTIONS = ['w-24'];
