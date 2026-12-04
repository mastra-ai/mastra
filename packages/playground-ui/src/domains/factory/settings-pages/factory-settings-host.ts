import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';

import type { FactorySettingsBehavior } from './behavior-section';
import type { FactorySettingsIntake } from './intake-section';
import type { FactorySettingsManage } from './manage-factory-section';
import type { FactorySettingsRepositories } from './repositories-section';
import type { FactorySettingsSkills } from './skills-section';
import type { FactorySettingsTools } from './tools-section';

/** What the Models section shows: the routing cards and, when the host has it, voice input. */
export interface FactorySettingsModels {
  /** `ModelRoutingView`, or its `.Skeleton` or `.Error` part while the host's routing loads or fails. */
  routing: ReactNode;
  voice?: ReactNode;
}

/**
 * What the shared settings sections read from the app around them. Sections never touch a router or the app's
 * hooks: each host (Factory, Platform) supplies the slice for every section it lists.
 */
export interface FactorySettingsHost {
  models?: FactorySettingsModels;
  tools?: FactorySettingsTools;
  behavior?: FactorySettingsBehavior;
  skills?: FactorySettingsSkills;
  intake?: FactorySettingsIntake;
  repositories?: FactorySettingsRepositories;
  manage?: FactorySettingsManage;
}

export const FactorySettingsHostContext = createContext<FactorySettingsHost | null>(null);

export function useFactorySettingsHost(): FactorySettingsHost {
  const host = useContext(FactorySettingsHostContext);
  if (!host) throw new Error('Factory settings sections must render inside FactorySettingsHostContext');
  return host;
}

export function useFactorySettingsSlice<K extends keyof FactorySettingsHost>(
  key: K,
): NonNullable<FactorySettingsHost[K]> {
  const slice = useFactorySettingsHost()[key];
  if (!slice) throw new Error(`The settings host does not supply "${key}"`);
  return slice;
}
