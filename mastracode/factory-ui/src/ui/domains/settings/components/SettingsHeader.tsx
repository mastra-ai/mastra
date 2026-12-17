import { SettingsHeader as SharedSettingsHeader } from '@mastra/playground-ui/domains/factory';

import { useSettingsSection } from '../hooks/useSettingsSection';
import { SETTINGS_SECTION_LABELS } from '../settingsSections';

export function SettingsHeader({ autoFocus = false }: { autoFocus?: boolean }) {
  const section = useSettingsSection();
  return <SharedSettingsHeader title={SETTINGS_SECTION_LABELS[section]} autoFocus={autoFocus} />;
}
