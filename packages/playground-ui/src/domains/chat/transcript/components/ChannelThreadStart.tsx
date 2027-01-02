import { chatPlatformDisplay } from '../services/chat-platforms';
import { Txt } from '@/ds/components/Txt';

export interface ChannelThreadStartProps {
  /** The channel's platform, from the thread's metadata, e.g. `slack`. */
  platform: string;
}

function platformName(platform: string) {
  return platform.charAt(0).toUpperCase() + platform.slice(1);
}

/** The top of a thread that came in from a channel: the platform it started on. */
export function ChannelThreadStart({ platform }: ChannelThreadStartProps) {
  const Icon = chatPlatformDisplay(platform)?.Icon;
  return (
    <div role="note" className="my-3 flex items-center gap-3 text-muted-foreground">
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
      <span className="flex max-w-full min-w-0 items-center gap-1.5">
        {Icon ? <Icon aria-hidden="true" className="size-icon-xs shrink-0" /> : null}
        <Txt as="span" variant="label" tone="muted" className="max-w-full min-w-0">
          Started in {platformName(platform)}
        </Txt>
      </span>
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
    </div>
  );
}
