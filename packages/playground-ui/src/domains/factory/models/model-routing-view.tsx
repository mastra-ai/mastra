import type { ReactNode } from 'react';

import { SettingsSubsection } from '../preferences/settings-subsection';

import { DEFAULTS_CONTENT_CLASS, DEFAULTS_HEADER_CLASS, DefaultsCard, DefaultsIdentity } from './defaults-card';
import { ModelPackListSkeleton } from './model-pack-list-skeleton';
import type { FactoryModelScope, ModelDefaults } from './model-routes';
import { ModelRoutingSwitch } from './model-routing-switch';
import { ProviderRowsSkeleton } from './provider-rows';
import { Skeleton } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';
import { SettingsContainer } from '@/ds/new/settings';

export interface ModelDefaultsSlots {
  packs: ReactNode;
  providers: ReactNode;
}

export interface ModelRoutingViewProps {
  /** Undefined while the Factory's routing loads. */
  scope: FactoryModelScope | undefined;
  loading: boolean;
  pending?: boolean;
  error?: string;
  /** Omit to show the routing without letting anyone switch it. */
  onPickScope?: (scope: FactoryModelScope) => void;
  personal: ModelDefaultsSlots;
  factory: ModelDefaultsSlots;
  /** Which card the page was linked to, so it opens expanded. */
  openedDefaults?: ModelDefaults;
  /** Rendered after the cards, e.g. a confirm dialog for a routing change. */
  children?: ReactNode;
}

export function ModelRoutingView({
  scope,
  loading,
  pending = false,
  error,
  onPickScope,
  personal,
  factory,
  openedDefaults,
  children,
}: ModelRoutingViewProps) {
  return (
    <SettingsSubsection
      scope="factory"
      title="Model routing"
      description="Which defaults chats and work-item runs use. Running threads keep the model they already picked."
      action={
        scope ? (
          <ModelRoutingSwitch
            value={scope}
            pending={pending}
            disabled={!onPickScope}
            onValueChange={next => onPickScope?.(next)}
          />
        ) : (
          loading && <Skeleton className="h-control-md w-72 rounded-full" />
        )
      }
    >
      <div className="flex flex-col gap-6">
        {error && (
          <Txt as="p" variant="caption" className="text-destructive-foreground" role="alert">
            {error}
          </Txt>
        )}
        {loading && (
          <div role="status" aria-label="Loading model defaults" className="flex flex-col gap-3">
            {(['personal', 'factory'] as const).map(defaults => (
              <SettingsContainer key={defaults} aria-hidden>
                <section>
                  <header className={DEFAULTS_HEADER_CLASS}>
                    <DefaultsIdentity defaults={defaults} />
                    <Skeleton className="ml-auto h-6 w-28 rounded-md" />
                  </header>
                  <div className={DEFAULTS_CONTENT_CLASS}>
                    <ModelPackListSkeleton label="Loading model packs" />
                    <hr className="h-px border-0 bg-border" />
                    <ProviderRowsSkeleton />
                  </div>
                </section>
              </SettingsContainer>
            ))}
          </div>
        )}
        {scope && (
          <div className="flex flex-col gap-3">
            <DefaultsCard
              defaults="personal"
              scope={scope}
              packs={personal.packs}
              providers={personal.providers}
              openedByLink={openedDefaults === 'personal'}
            />
            <DefaultsCard
              defaults="factory"
              scope={scope}
              packs={factory.packs}
              providers={factory.providers}
              openedByLink={openedDefaults === 'factory'}
            />
          </div>
        )}
        {children}
      </div>
    </SettingsSubsection>
  );
}
