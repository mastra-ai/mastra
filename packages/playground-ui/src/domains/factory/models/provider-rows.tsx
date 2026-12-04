import type { ComponentProps, ReactNode } from 'react';
import { ListHeading } from './list-heading';
import { providerDisplayName } from './model-picker-catalog';
import { ProviderBrandIcon } from './provider-brand-icon';
import { Skeleton, SkeletonText } from '@/ds/components/Skeleton';
import { Status } from '@/ds/components/StatusIndicators';
import type { StatusPresentation } from '@/ds/components/StatusIndicators';

import { Txt } from '@/ds/components/Txt';
import { IconBox } from '@/ds/icons/central/IconBox';
import { IconServer } from '@/ds/icons/central/IconServer';

const CONNECTED_ROW_CLASS = 'flex min-h-10 items-center gap-2.5 py-1.5 pr-1.5 pl-3';

export function ProviderRows(props: Omit<ComponentProps<'ul'>, 'className'>) {
  return <ul {...props} className="divide-y divide-border" />;
}

/**
 * The providers while they load. `rows` is how many the list is expected to hold (the last count seen, say); none
 * holds the place of its "No providers yet." line.
 */
export function ProviderRowsSkeleton({ description, rows = 2 }: { description?: string; rows?: number }) {
  return (
    <div role="status" aria-label="Loading providers" className="flex flex-col gap-1">
      <ListHeading label="Providers" description={description} />
      {rows === 0 ? (
        <SkeletonText line="text-caption" className="w-28" />
      ) : (
        <ProviderRows aria-hidden>
          {Array.from({ length: rows }, (_, index) => (
            <li key={index} className={CONNECTED_ROW_CLASS}>
              <Skeleton className="size-icon-md shrink-0 rounded-sm" />
              <span className="flex min-w-0 flex-1">
                <SkeletonText line="text-caption" className="w-32" />
              </span>
              <SkeletonText line="text-meta" className="w-16" />
              <span className="size-control-sm shrink-0" />
            </li>
          ))}
        </ProviderRows>
      )}
    </div>
  );
}

/** The row's name on one line, and a detail that wraps rather than hiding a URL or a balance. */
function RowTitle({ title, detail }: { title: string; detail: ReactNode }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <Txt as="span" variant="caption" className="truncate">
        {title}
      </Txt>
      {detail && (
        <Txt as="span" variant="meta" tone="muted" className="break-words">
          {detail}
        </Txt>
      )}
    </span>
  );
}

/** A provider connected at a scope in a provider list: what it is, its status and its actions. */
export function ConnectedRow({
  icon,
  title,
  detail,
  status,
  children,
}: {
  icon: ReactNode;
  title: string;
  detail?: ReactNode;
  status?: StatusPresentation;
  /** The row's actions. A row without any keeps the column so statuses line up. */
  children?: ReactNode;
}) {
  return (
    <li className={CONNECTED_ROW_CLASS}>
      {icon}
      <RowTitle title={title} detail={detail} />
      <Txt as="span" variant="meta" tone="muted" className="shrink-0">
        {status && <Status presentation={status} />}
      </Txt>
      {children ?? <span aria-hidden="true" className="size-control-sm shrink-0" />}
    </li>
  );
}

/** One choice in the Add provider drawer: what it is, an optional note, and the ways to add it. */
export function OptionRow({
  icon,
  title,
  detail,
  children,
}: {
  icon: ReactNode;
  title: string;
  detail: ReactNode;
  children: ReactNode;
}) {
  return (
    <li className="flex min-h-12 items-center gap-3 py-2 pr-2 pl-3">
      {icon}
      <RowTitle title={title} detail={detail} />
      {children}
    </li>
  );
}

export function ProviderIcon({ provider }: { provider: string }) {
  return (
    <ProviderBrandIcon provider={provider} fallback={<IconBox className="size-icon-md text-muted-foreground" />} />
  );
}

export function CustomEndpointIcon() {
  return <IconServer aria-hidden="true" className="size-icon-md shrink-0 text-muted-foreground" />;
}

export function ProviderOptionRow({
  provider,
  label,
  children,
}: {
  provider: string;
  label: ReactNode;
  children: ReactNode;
}) {
  return (
    <OptionRow icon={<ProviderIcon provider={provider} />} title={providerDisplayName(provider)} detail={label}>
      {children}
    </OptionRow>
  );
}
