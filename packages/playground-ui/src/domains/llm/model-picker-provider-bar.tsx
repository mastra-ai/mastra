import type { MouseEvent } from 'react';
import type { ModelPickerProvider } from './model-picker-types';
import { ProviderLogo } from './provider-logo';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { Txt } from '@/ds/components/Txt';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconExclamationTriangle } from '@/ds/icons/central/IconExclamationTriangle';
import { cn } from '@/utils/cn';

/** "Provider …": a small pill around its own text when it opens a menu. */
const providerClass = '-ml-1.5 flex h-6 min-w-0 items-center gap-1.5 rounded-md pr-1 pl-1.5 text-menu text-foreground';

interface ModelPickerProviderBarProps {
  /** In menu order. */
  providers: ModelPickerProvider[];
  value: string;
  onChange: (providerId: string) => void;
  /** Closes the picker once a notice's action leads somewhere else (a page, a dialog). */
  onAction: () => void;
  sheet: boolean;
}

/**
 * Under the list: the provider the listed models run on, a menu to switch it when there are several, and what stops
 * its models from running, with the fix.
 */
export function ModelPickerProviderBar({ providers, value, onChange, onAction, sheet }: ModelPickerProviderBarProps) {
  const current = providers.find(provider => provider.id === value);
  if (!current) return null;
  const notice = current.notice;
  const label = (
    <>
      {/* A narrow picker gives the word's room to the notice. */}
      <span className={cn('shrink-0 text-muted-foreground', notice && '@max-[27rem]/model-picker:hidden')}>
        Provider
      </span>
      <ProviderLogo providerId={current.id} size={14} />
      <span className="truncate">{current.name}</span>
    </>
  );

  return (
    <div
      className={cn(
        'box-content flex h-control-md shrink-0 items-center gap-3 border-t border-border px-3 py-1',
        sheet && 'px-4',
      )}
    >
      {providers.length > 1 ? (
        <DropdownMenu>
          <DropdownMenu.Trigger
            render={
              <button
                type="button"
                // The word "Provider" can be hidden for room; the name keeps it.
                aria-label={`Provider: ${current.name}`}
                className={cn(providerClass, 'hover:bg-fill-subtle data-[popup-open]:bg-fill-subtle')}
              >
                {label}
                <DisclosureChevron tone="muted" className="size-4" />
              </button>
            }
          />
          <DropdownMenu.Content className="w-60">
            {providers.map(provider => (
              <DropdownMenu.Item key={provider.id} onClick={() => onChange(provider.id)}>
                <span className={cn('flex shrink-0', provider.connected === false && 'opacity-50')}>
                  <ProviderLogo providerId={provider.id} size={14} />
                </span>
                <span className={cn('truncate', provider.connected === false && 'text-muted-foreground')}>
                  {provider.name}
                </span>
                {/* One fixed slot: the check on the current provider, else "Needs a key" on one without. */}
                <span className="ml-auto flex w-20 shrink-0 items-center justify-end">
                  {provider.id === value ? (
                    <IconCheckmark2Medium aria-label="Current" className="size-icon-sm" />
                  ) : provider.connected === false ? (
                    <Txt as="span" variant="meta" tone="muted">
                      Needs a key
                    </Txt>
                  ) : null}
                </span>
              </DropdownMenu.Item>
            ))}
          </DropdownMenu.Content>
        </DropdownMenu>
      ) : (
        <div className={providerClass}>{label}</div>
      )}
      {notice ? (
        <span
          role="status"
          className="ml-auto flex min-w-0 items-center gap-1.5 text-caption text-warning-foreground"
          onClick={(event: MouseEvent) => {
            if (event.target instanceof Element && event.target.closest('a, button')) onAction();
          }}
        >
          <IconExclamationTriangle aria-hidden className="size-icon-xs shrink-0" />
          <span className="truncate">{notice.message}</span>
          {notice.action ? <span className="shrink-0">{notice.action}</span> : null}
        </span>
      ) : null}
    </div>
  );
}
