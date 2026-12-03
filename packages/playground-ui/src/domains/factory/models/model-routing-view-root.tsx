import { useState } from 'react';
import type { ReactNode } from 'react';

import { SettingsSubsection } from '../preferences/settings-subsection';

import { DefaultsCard } from './defaults-card';
import type { FactoryModelScope, ModelDefaults } from './model-routes';
import { ModelRoutingSwitch } from './model-routing-switch';
import { Txt } from '@/ds/components/Txt';

export interface ModelDefaultsSlots {
  packs: ReactNode;
  providers: ReactNode;
}

/** A routing change the user picked, waiting for the host's confirmation. `to` is undefined once none is waiting. */
export interface ModelRoutingChange {
  from: FactoryModelScope;
  to: FactoryModelScope | undefined;
  onConfirm: () => void;
  onCancel: () => void;
}

export interface ModelRoutingViewProps {
  /** The Factory's saved routing. */
  scope: FactoryModelScope;
  /**
   * Saves a new routing. The switch shows the picked routing as busy until the promise settles, then the host's
   * `scope`, and the rejection's message when it fails. Omit to show the routing without letting anyone switch it.
   */
  onChangeScope?: (scope: FactoryModelScope) => Promise<unknown>;
  /** Asks before a change is saved, e.g. a dialog. Rendered with every change so it can animate open and closed. */
  confirmChange?: (change: ModelRoutingChange) => ReactNode;
  personal: ModelDefaultsSlots;
  factory: ModelDefaultsSlots;
  /** Which card the page was linked to, so it opens expanded. */
  openedDefaults?: ModelDefaults;
}

export const TITLE = 'Model routing';
export const DESCRIPTION =
  'Which defaults chats and work-item runs use. Running threads keep the model they already picked.';

export function ModelRoutingViewRoot({
  scope,
  onChangeScope,
  confirmChange,
  personal,
  factory,
  openedDefaults,
}: ModelRoutingViewProps) {
  const [requested, setRequested] = useState<FactoryModelScope>();
  // The routing being saved, shown until the save settles.
  const [saving, setSaving] = useState<FactoryModelScope>();
  const [failure, setFailure] = useState<string>();
  const shown = saving ?? scope;

  const save = async (next: FactoryModelScope) => {
    if (!onChangeScope) return;
    setRequested(undefined);
    setFailure(undefined);
    setSaving(next);
    try {
      await onChangeScope(next);
    } catch (caught) {
      setFailure(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(undefined);
    }
  };

  const pick = (next: FactoryModelScope) => {
    if (next === shown || saving) return;
    if (confirmChange) setRequested(next);
    else void save(next);
  };

  return (
    <SettingsSubsection
      scope="factory"
      title={TITLE}
      description={DESCRIPTION}
      action={
        // Busy while a picked routing saves; the switch shows it meanwhile.
        <div aria-busy={saving !== undefined}>
          <ModelRoutingSwitch value={shown} disabled={!onChangeScope} onValueChange={pick} />
        </div>
      }
    >
      <div className="flex flex-col gap-6">
        {failure && (
          <Txt as="p" variant="caption" className="text-destructive-foreground" role="alert">
            {failure}
          </Txt>
        )}
        <div className="flex flex-col gap-3">
          <DefaultsCard
            defaults="personal"
            scope={shown}
            packs={personal.packs}
            providers={personal.providers}
            openedByLink={openedDefaults === 'personal'}
          />
          <DefaultsCard
            defaults="factory"
            scope={shown}
            packs={factory.packs}
            providers={factory.providers}
            openedByLink={openedDefaults === 'factory'}
          />
        </div>
        {confirmChange?.({
          from: shown,
          to: requested,
          onConfirm: () => requested && void save(requested),
          onCancel: () => setRequested(undefined),
        })}
      </div>
    </SettingsSubsection>
  );
}
