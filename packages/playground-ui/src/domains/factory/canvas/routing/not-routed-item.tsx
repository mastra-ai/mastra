import type { ReactNode } from 'react';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';

/** One item no board took: where it came from, why, and when, with Why? and, for editors, Route again. */
export function NotRoutedItem({
  item,
  icon,
  source,
  routing,
  onWhy,
  onRouteAgain,
}: {
  item: { title: string; url: string | null; reason: string | null; decidedAt: string };
  /** The mark of the provider it came from, when known. */
  icon?: ReactNode;
  /** Where it came from, without the provider, such as `acme/app#1`. */
  source?: string;
  /** Route again is running for this item. */
  routing: boolean;
  onWhy: () => void;
  /** Unset when the caller can't route items again. */
  onRouteAgain?: () => void;
}) {
  return (
    <li className="flex items-center gap-2 border-t border-border py-2">
      {icon}
      <span className="flex min-w-0 flex-1 flex-col">
        <Txt as="span" variant="body-sm" tone="ink" truncate>
          {item.url ? (
            <a href={item.url} target="_blank" rel="noreferrer" className="hover:underline">
              {item.title}
            </a>
          ) : (
            item.title
          )}
        </Txt>
        <span className="flex min-w-0 gap-1.5">
          {source && (
            <Txt as="span" variant="caption" tone="muted" truncate>
              {source}
            </Txt>
          )}
          <Txt as="span" variant="caption" tone="muted" truncate>
            {item.reason ?? 'No board’s rules match it.'}
          </Txt>
          <Txt as="time" variant="caption" tone="muted" dateTime={item.decidedAt} className="shrink-0">
            {new Date(item.decidedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
          </Txt>
        </span>
      </span>
      <Button size="sm" variant="ghost" onClick={onWhy}>
        Why?
      </Button>
      {onRouteAgain && (
        <Button
          size="sm"
          variant="ghost"
          tooltip="Change a board’s rules, then route it again."
          onClick={onRouteAgain}
          loading={routing}
        >
          Route again
        </Button>
      )}
    </li>
  );
}
