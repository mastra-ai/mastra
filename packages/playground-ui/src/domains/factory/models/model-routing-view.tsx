import type { ReactNode } from 'react';

import { SettingsSubsection } from '../preferences/settings-subsection';

import { DefaultsCard } from './defaults-card';
import type { FactoryModelScope, ModelDefaults } from './model-routes';
import { ModelRoutingSkeleton } from './model-routing-skeleton';
import { ModelRoutingSwitch } from './model-routing-switch';
import { Skeleton } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';

export interface ModelDefaultsSlots {
  packs: ReactNode;
  providers: ReactNode;
}

export interface ModelRoutingViewProps {
  personal: ModelDefaultsSlots;
  factory: ModelDefaultsSlots;
  /** Which card the page was linked to, so it opens expanded. */
  openedDefaults?: ModelDefaults;
}

  scope,
  personal,
  factory,
  openedDefaults,
}: ModelRoutingViewProps) {
  return (
    <SettingsSubsection
      scope="factory"
      action={
      }
    >
      <div className="flex flex-col gap-6">
          <Txt as="p" variant="caption" className="text-destructive-foreground" role="alert">
          </Txt>
        )}
        )}
      </div>
    </SettingsSubsection>
  );
}
