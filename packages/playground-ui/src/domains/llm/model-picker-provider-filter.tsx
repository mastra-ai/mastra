import type { ReactNode } from 'react';
import type { ModelPickerProvider } from './model-picker-types';
import { Button } from '@/ds/components/Button';
import { cn } from '@/utils/cn';

interface ModelPickerProviderFilterProps {
  providers: ModelPickerProvider[];
  value?: string;
  onChange: (providerId: string | undefined) => void;
  /** Providers kept out of the row; a trailing button lists them. */
  moreCount: number;
  browsingMore: boolean;
  onBrowseMore: () => void;
  renderProviderIcon: (providerId: string) => ReactNode;
  sheet: boolean;
}

/** Why a provider's pill is marked: its models can't run (it has a notice), or it has no credentials. */
function pillStatus(provider: ModelPickerProvider) {
  if (provider.notice) return "can't run";
  if (provider.connected === false) return 'not connected';
  return undefined;
}

/** "All", one toggle per provider (pressing the active one again shows all), then the rest behind one button. */
export function ModelPickerProviderFilter({
  providers,
  value,
  onChange,
  moreCount,
  browsingMore,
  onBrowseMore,
  renderProviderIcon,
  sheet,
}: ModelPickerProviderFilterProps) {
  // A sheet is touch-first: 44px targets, with the pill's side inset as its knob.
  const pillClassName = cn('shrink-0', sheet && 'h-11 [--control-px:1rem]');
  const allPressed = !value && !browsingMore;
  return (
    <div
      role="group"
      aria-label="Filter by provider"
      className="flex [scrollbar-width:thin] items-center gap-1 overflow-x-auto px-2 py-1.5"
    >
      <Button
        type="button"
        variant={allPressed ? 'subtle' : 'ghost'}
        size="sm"
        className={pillClassName}
        aria-pressed={allPressed}
        onClick={() => onChange(undefined)}
      >
        All
      </Button>
      {providers.map(provider => {
        const status = pillStatus(provider);
        return (
          <Button
            key={provider.id}
            type="button"
            variant={value === provider.id ? 'subtle' : 'ghost'}
            size="icon-sm"
            className={cn('relative shrink-0', sheet && 'size-11')}
            aria-pressed={value === provider.id}
            aria-label={status ? `${provider.name}, ${status}` : provider.name}
            tooltip={status ? `${provider.name} (${status})` : provider.name}
            onClick={() => onChange(value === provider.id ? undefined : provider.id)}
          >
            {renderProviderIcon(provider.id)}
            {status ? (
              <span
                aria-hidden
                className={cn(
                  'absolute top-1 right-1 size-1.5 rounded-full',
                  status === "can't run" ? 'bg-warning-indicator' : 'bg-destructive-indicator',
                )}
              />
            ) : null}
          </Button>
        );
      })}
      {moreCount > 0 ? (
        <Button
          type="button"
          variant={browsingMore ? 'subtle' : 'ghost'}
          size="sm"
          className={pillClassName}
          aria-pressed={browsingMore}
          aria-label={`${moreCount} more providers`}
          onClick={onBrowseMore}
        >
          +{moreCount}
        </Button>
      ) : null}
    </div>
  );
}
