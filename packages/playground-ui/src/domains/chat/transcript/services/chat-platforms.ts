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

/** For a platform named by stored data, which can be one we don't know. */
export function chatPlatformDisplay(platform: string): ChatPlatformDisplay | undefined {
  return CHAT_PLATFORM_DISPLAY[platform as ChatPlatform];
}
