import type { ChatPlatform } from '@internal/factory-contract';
import type { ComponentType, SVGProps } from 'react';

import { DiscordIcon } from '@/ds/icons/DiscordIcon';
import { SlackIcon } from '@/ds/icons/SlackIcon';

interface ChatPlatformDisplay {
  name: string;
  Icon: ComponentType<SVGProps<SVGSVGElement>>;
}

export const CHAT_PLATFORM_DISPLAY: Record<ChatPlatform, ChatPlatformDisplay> = {
  slack: { name: 'Slack', Icon: SlackIcon },
  discord: { name: 'Discord', Icon: DiscordIcon },
};

/** How to show the platform a message or thread came from; one we have no logo for goes by its id. */
export function chatPlatformDisplay(platform: string): Partial<ChatPlatformDisplay> & { name: string } {
  return (
    CHAT_PLATFORM_DISPLAY[platform as ChatPlatform] ?? { name: platform.charAt(0).toUpperCase() + platform.slice(1) }
  );
}
