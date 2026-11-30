import { useState } from 'react';
import type { ReactNode } from 'react';
import type { IntakeConfig } from './intake-types';
import { Button } from '@/ds/components/Button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ds/components/Collapsible';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { Metadata } from '@/ds/components/Metadata';
import { SettingsContainer, SettingsItem, SettingsItemIcon } from '@/ds/new/settings';

export interface IntakeSectionProps {
  config: IntakeConfig;
  listed: boolean;
}

export function IntakeProviderCard({
  name,
  icon,
  account,
  listed,
  description,
  action,
  connection,
  attention = false,
  children,
}: {
  name: string;
  icon: ReactNode;
  account?: string;
  listed: boolean;
  description?: string;
  action?: ReactNode;
  connection?: ReactNode;
  /** Something in the folded configuration needs the user, so the card stays open to show it. */
  attention?: boolean;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(attention);
  // Open for an issue and stay open once it clears, so the fix in view doesn't fold away.
  if (attention && !open) setOpen(true);
  const hasDetails = Boolean(account || description);
  const collapsible = listed && Boolean(children);
  const toggle = collapsible ? (
    <CollapsibleTrigger
      render={
        <Button variant="ghost" size="sm" iconEnd={<DisclosureChevron />} aria-label={`Configure ${name}`}>
          Configure
        </Button>
      }
    />
  ) : undefined;
  const hasActions = Boolean(action || connection || toggle);
  const summary = (
    <SettingsItem
      media={<SettingsItemIcon>{icon}</SettingsItemIcon>}
      title={name}
      description={hasDetails ? <IntakeProviderDetails account={account} description={description} /> : undefined}
    >
      {hasActions ? <IntakeProviderActions action={action} connection={connection} toggle={toggle} /> : undefined}
    </SettingsItem>
  );
  if (!listed) return summary;
  if (!collapsible) {
    return (
      <SettingsContainer role="region" aria-label={name}>
        {summary}
      </SettingsContainer>
    );
  }
  return (
    <SettingsContainer role="region" aria-label={name}>
      <Collapsible open={open} onOpenChange={next => setOpen(next || attention)}>
        {summary}
        {/* The collapsible is one card row, so its body draws the row divider and spacing itself. */}
        <CollapsibleContent>
          <div className="mt-3.25 flex flex-col gap-3 border-t border-separator pt-3.25">{children}</div>
        </CollapsibleContent>
      </Collapsible>
    </SettingsContainer>
  );
}

function IntakeProviderDetails({ account, description }: { account?: string; description?: string }) {
  return (
    // Metadata items wrap, so long status lines aren't cut off.
    <Metadata>
      {account && <Metadata.Item>{account}</Metadata.Item>}
      {description && <Metadata.Item>{description}</Metadata.Item>}
    </Metadata>
  );
}

function IntakeProviderActions({
  action,
  connection,
  toggle,
}: {
  action?: ReactNode;
  connection?: ReactNode;
  toggle?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-3">
      {action}
      {connection}
      {toggle}
    </div>
  );
}
