import type { ReactNode } from 'react';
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

function RowMarker({ label, children }: { label: string; children: ReactNode }) {
  return (
    <span role="img" aria-label={label} title={label} className="flex shrink-0 text-subtle-foreground">
      {children}
    </span>
  );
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
        <Avatar.Group size="inline" className="shrink-0">
          {agents.map(agent => (
            <Avatar key={agent.id} name={agent.name} src={agent.avatar} size="inline" />
          ))}
        </Avatar.Group>
        <Txt as="span" variant="body-sm" className="min-w-0 flex-1 truncate">
          {title}
        </Txt>
        {origin === 'slack' ? (
          <RowMarker label="From Slack">
            <Icon size="xs">
              <SlackIcon />
            </Icon>
          </RowMarker>
        ) : null}
        {origin === 'schedule' ? (
          <RowMarker label="Scheduled run">
            <Icon size="xs">
              <IconClock />
            </Icon>
          </RowMarker>
        ) : null}
        {owner ? (
          <RowMarker label={`Shared by ${owner.name}`}>
            <Avatar name={owner.name} src={owner.avatar} size="inline" />
          </RowMarker>
        ) : null}
        {isPrivate ? (
          <RowMarker label="Private">
            <Icon size="xs">
              <IconLock />
            </Icon>
          </RowMarker>
        ) : null}
        <Txt as="span" variant="caption" tone="muted" className="shrink-0 tabular-nums">
          {updated}
        </Txt>
      </Link>
    </li>
  );
}
