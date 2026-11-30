import { PreferencesSettings } from '../preferences/preferences-settings';
import type { PreferencesNotifications } from '../preferences/preferences-settings';

export type { PreferencesNotifications };

/** Theme, completion sound and, when the host has session settings, how completion alerts are delivered. */
export function PreferencesSection({
  notifications,
  title,
  showTheme,
}: {
  notifications?: PreferencesNotifications;
  title?: string;
  showTheme?: boolean;
}) {
  return <PreferencesSettings notifications={notifications} title={title} showTheme={showTheme} />;
}
