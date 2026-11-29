import { PreferencesSettings } from '../preferences/preferences-settings';

/** Theme and completion sound. Stored in the browser, so it needs nothing from the host. */
export function PreferencesSection() {
  return <PreferencesSettings />;
}
