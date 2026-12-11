import type { ReactNode } from 'react';
import { ThreadRowMarker } from './thread-row-marker';
import { Avatar } from '@/ds/components/Avatar';
import { Txt } from '@/ds/components/Txt';
import { IconClock } from '@/ds/icons/central/IconClock';
import { IconLock } from '@/ds/icons/central/IconLock';
import { Icon } from '@/ds/icons/Icon';
import { SlackIcon } from '@/ds/icons/SlackIcon';
import { useLinkComponent } from '@/lib/framework';

export interface ThreadRowAgent {
  id: string;
  name: string;
  avatar?: string;
}

export interface ThreadRowProps {
  href: string;
  title: ReactNode;
  updated: ReactNode;
  agents: ThreadRowAgent[];
  current?: boolean;
  private?: boolean;
  /** Where the thread started when it wasn't the web chat: a Slack channel, or a scheduled run. */
  origin?: 'slack' | 'schedule';
  /** The teammate who started a thread they shared with the project. */
  owner?: { name: string; avatar?: string };
}

export function ThreadRow({
  href,
  title,
  updated,
  agents,
  current,
  private: isPrivate,
  origin,
  owner,
}: ThreadRowProps) {
  const { Link } = useLinkComponent();
  return (
    <li>
      <Link
        href={href}
        aria-current={current ? 'page' : undefined}
        className="flex items-center gap-2 rounded-lg p-1.5 text-muted-foreground hover:bg-fill-subtle aria-[current=page]:bg-fill aria-[current=page]:text-foreground"
      >
        {agents.length > 0 ? (
          <ThreadRowMarker label={agents.map(agent => agent.name).join(', ')}>
            <Avatar.Group size="inline">
              {agents.map(agent => (
                <Avatar key={agent.id} name={agent.name} src={agent.avatar} size="inline" />
              ))}
            </Avatar.Group>
          </ThreadRowMarker>
        ) : null}
        <Txt as="span" variant="body-sm" truncate className="min-w-0 flex-1">
          {title}
        </Txt>
        {origin === 'slack' ? (
          <ThreadRowMarker label="From Slack">
            <Icon size="xs">
              <SlackIcon />
            </Icon>
          </ThreadRowMarker>
        ) : null}
        {origin === 'schedule' ? (
          <ThreadRowMarker label="Scheduled run">
            <Icon size="xs">
              <IconClock />
            </Icon>
          </ThreadRowMarker>
        ) : null}
        {owner ? (
          <ThreadRowMarker label={`Shared by ${owner.name}`}>
            <Avatar name={owner.name} src={owner.avatar} size="inline" />
          </ThreadRowMarker>
        ) : null}
        {isPrivate ? (
          <ThreadRowMarker label="Private">
            <Icon size="xs">
              <IconLock />
            </Icon>
          </ThreadRowMarker>
        ) : null}
        <Txt as="span" variant="caption" tone="muted" font="mono" className="shrink-0">
          {updated}
        </Txt>
      </Link>
    </li>
  );
}
