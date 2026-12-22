import { linkCountsText } from '../lib/linkCountsText';
import { Badge } from '@/ds/components/Badge';
import { Metadata } from '@/ds/components/Metadata';
import { Txt } from '@/ds/components/Txt';

export interface KnowledgePageCardProps {
  name: string;
  /** `Page`, `Scope`, `Timeline` or a scope's display label. */
  kind: string;
  /** Where the page sits, from its root scope down, in names (`Acme › Support`). */
  path?: string;
  /** Already formatted (`1000+` when the server capped the count); left out when unknown or zero. */
  childCount?: string;
  /** Left out when unknown or both zero. */
  links?: { in: number; out: number };
  /** Of `links`, how many go to pages the graph doesn't draw. */
  notShown?: number;
}

/**
 * What a hover says about a page, read top down: its name, where it lives, then what kind it is and what hangs off
 * it. The graph's circles and dots and the hover cards on page links in chat all draw it. The page's address is
 * left to the page itself, where it can be read and copied whole.
 */
function childrenText(childCount: string | undefined): string | undefined {
  if (!childCount || childCount === '0') return undefined;
  const noun = childCount === '1' ? 'child' : 'children';
  return `${childCount} ${noun}`;
}

export function KnowledgePageCard({ name, kind, path, childCount, links, notShown }: KnowledgePageCardProps) {
  const children = childrenText(childCount);
  const linkText = links && (links.in > 0 || links.out > 0) ? linkCountsText(links, notShown) : undefined;
  return (
    <span className="flex min-w-0 flex-col gap-1">
      <span className="flex min-w-0 flex-col">
        <Txt as="span" variant="label" tone="ink">
          {name}
        </Txt>
        {path && path !== name ? (
          <Txt as="span" variant="caption" tone="muted" truncate>
            {path}
          </Txt>
        ) : null}
      </span>
      <Txt as="span" variant="caption" tone="muted">
        <Metadata>
          <Metadata.Item>
            <Badge size="sm" emphasis="subtle">
              {kind}
            </Badge>
          </Metadata.Item>
          {children ? <Metadata.Item>{children}</Metadata.Item> : null}
          {linkText ? <Metadata.Item>{linkText}</Metadata.Item> : null}
        </Metadata>
      </Txt>
    </span>
  );
}
