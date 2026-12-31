import type { AgentControllerSessionSettings } from '@mastra/client-js';
import { playDoneSound, saveDoneSound, useDoneSound } from './done-sound';

import type { DoneSound } from './done-sound';
import { SettingsSubsection } from './settings-subsection';
import { SoundPicker } from './sound-picker';

import { SegmentedControl, SegmentedControlItem } from '@/ds/components/SegmentedControl';
import { ThemeToggle } from '@/ds/components/ThemeToggle';
import { SettingsContainer, SettingsRow } from '@/ds/new/settings';

type NotificationMode = AgentControllerSessionSettings['notifications'];

/** Completion alerts. Stored with the session settings, so the host supplies them. */
export interface PreferencesNotifications {
  mode: NotificationMode;
  disabled?: boolean;
  onChange: (mode: NotificationMode) => void;
}

export function PreferencesSettings({
  notifications,
  title = 'Preferences',
  showTheme = true,
}: {
  notifications?: PreferencesNotifications;
  /** Group heading. Override when the page itself is already titled Preferences. */
  title?: string;
  /** Hide when the host already offers a theme control elsewhere. */
  showTheme?: boolean;
}) {
  const doneSound = useDoneSound();
  const changeDoneSound = (next: DoneSound) => {
    saveDoneSound(next);
    playDoneSound(next);
  };
  return (
    <SettingsSubsection
      scope="personal"
      title={title}
      description={notifications ? undefined : 'Stored in this browser.'}
    >
      <SettingsContainer>
        {showTheme && (
          <SettingsRow label="Theme" description="Color scheme for the interface.">
            <ThemeToggle />
          </SettingsRow>
        )}
        <SettingsRow label="Completion sound" description="Played when an agent run finishes.">
          <SoundPicker value={doneSound} onChange={changeDoneSound} />
        </SettingsRow>
        {notifications && (
          <SettingsRow label="Notifications" description="How completion alerts are delivered.">
            <SegmentedControl
              aria-label="Notifications"
              value={notifications.mode}
              disabled={notifications.disabled}
              onValueChange={notifications.onChange}
            >
              <SegmentedControlItem value="off">Off</SegmentedControlItem>
              <SegmentedControlItem value="bell">Bell</SegmentedControlItem>
              <SegmentedControlItem value="system">System</SegmentedControlItem>
              <SegmentedControlItem value="both">Both</SegmentedControlItem>
            </SegmentedControl>
          </SettingsRow>
        )}
      </SettingsContainer>
    </SettingsSubsection>
  );
}
