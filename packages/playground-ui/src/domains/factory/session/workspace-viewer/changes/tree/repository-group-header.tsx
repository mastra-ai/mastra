import type { ReactNode } from 'react';

import { REPOSITORY_PROVIDER_ICONS } from '../../../frame/workspace-section/repository-provider-icons';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import type { RepositoryProvider } from '@/ds/components/RepositoryList';
import { Txt } from '@/ds/components/Txt';

interface RepositoryGroupHeaderProps {
  label: string;
  provider?: RepositoryProvider;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children?: ReactNode;
}

export function RepositoryGroupHeader({ label, provider, open, onOpenChange, children }: RepositoryGroupHeaderProps) {
  const ProviderIcon = provider && REPOSITORY_PROVIDER_ICONS[provider];
  return (
    <button
      type="button"
      className="flex min-h-8 w-full items-center gap-1.5 px-2 text-left"
      aria-expanded={open}
      aria-label={`${open ? 'Hide' : 'Show'} files in ${label}`}
      data-testid="workspace-repository-group"
      onClick={() => onOpenChange(!open)}
    >
      <DisclosureChevron direction="right" tone="muted" className="size-3.5" />
      {ProviderIcon ? (
        <span aria-hidden="true" className="flex shrink-0 items-center" data-testid={`repository-provider-${provider}`}>
          <ProviderIcon className="size-3.5 shrink-0 text-foreground" />
        </span>
      ) : null}
      <Txt as="span" tone="ink" variant="column" font="mono" truncate className="min-w-0 flex-1">
        {label}
      </Txt>
      {children}
    </button>
  );
}
