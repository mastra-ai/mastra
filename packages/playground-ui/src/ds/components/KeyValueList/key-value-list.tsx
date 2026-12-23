import React from 'react';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/ds/components/HoverCard';
import { Txt } from '@/ds/components/Txt';
import { IconChevronRightMedium } from '@/ds/icons/central/IconChevronRightMedium';
import { stackedRowHeight, stackedRowsGap } from '@/ds/primitives/stack';
import { textStyle } from '@/ds/primitives/text';
import { VisuallyHidden } from '@/ds/primitives/visually-hidden';
import type { LinkComponent } from '@/ds/types/link-component';
import { cn } from '@/lib/utils';

export type KeyValueListItemValue = {
  id: string;
  name: React.ReactNode;
  path?: string;
  description?: React.ReactNode;
};

export type KeyValueListItemData = {
  key: string;
  /** Plain text in most cases; a node when the label itself is interactive (e.g. a link). */
  label: React.ReactNode;
  value: Value;
  icon?: React.ReactNode;
  separator?: React.ReactNode;
  /** The value is a machine identifier (a commit, an id, a hash): set it in the mono face at the list's size. */
  mono?: boolean;
};

type Value = React.ReactNode | KeyValueListItemValue[];
export type KeyValueListProps = {
  data: KeyValueListItemData[];
  labelsAreHidden?: boolean;
  className?: string;
  isLoading?: boolean;
  LinkComponent?: LinkComponent;
  /**
   * How the width splits. `fit` (default): the labels take the width of the widest one and the values the rest.
   * `even`: labels and values take half each, so short values line up as in a table of settings.
   */
  columns?: 'fit' | 'even';
};

const columnStyles = {
  fit: 'grid-cols-[auto_1fr]',
  even: 'grid-cols-2',
};

export function KeyValueList({
  data,
  className,
  labelsAreHidden,
  isLoading,
  LinkComponent: Link,
  columns = 'fit',
}: KeyValueListProps) {
  const LabelWrapper = ({ children }: { children: React.ReactNode }) => {
    return labelsAreHidden ? <VisuallyHidden>{children}</VisuallyHidden> : children;
  };

  if (!data || data.length === 0) {
    return null;
  }

  return (
    <dl className={cn('grid content-start items-start gap-x-4', columnStyles[columns], stackedRowsGap, className)}>
      {data.map(({ key, label, value, icon, separator, mono }, index) => {
        const isValueItemArray = Array.isArray(value);

        return (
          <React.Fragment key={key ?? index}>
            <dt
              className={cn(
                'flex items-center justify-between gap-8 text-body-sm text-muted-foreground',
                stackedRowHeight,
              )}
            >
              <span
                className={cn(
                  'flex items-center gap-2',
                  '[&>svg]:size-[1.4em] [&>svg]:text-muted-foreground [&>svg]:opacity-50',
                  {
                    '[&>svg]:opacity-20': isLoading,
                  },
                )}
              >
                {icon} <LabelWrapper>{label}</LabelWrapper>
              </span>
              {!labelsAreHidden && (
                <span className={cn('text-muted-foreground', '[&>svg]:size-[1em] [&>svg]:text-muted-foreground')}>
                  {separator}
                </span>
              )}
            </dt>
            <dd
              className={cn(
                'flex flex-wrap items-center gap-2 text-body-sm text-wrap text-foreground',
                stackedRowHeight,
                mono && textStyle({ font: 'mono' }),
                'truncate [&>a]:flex [&>a]:min-h-6 [&>a]:w-auto [&>a]:max-w-full [&>a]:items-center [&>a]:gap-2 [&>a]:rounded-md [&>a]:bg-muted [&>a]:px-2 [&>a]:py-0.5 [&>a]:text-body-sm [&>a]:leading-none [&>a]:text-foreground [&>a]:transition-colors',
                '[&>a:hover]:bg-fill-subtle [&>a:hover]:text-foreground',
                '[&>a>svg]:ml-[-0.5em] [&>a>svg]:size-[1em] [&>a>svg]:text-muted-foreground',
              )}
            >
              {isLoading ? (
                <span
                  className={cn('w-full rounded-e-lg bg-muted')}
                  style={{ width: `${Math.floor(Math.random() * (90 - 30 + 1)) + 50}%` }}
                >
                  &nbsp;
                </span>
              ) : isValueItemArray ? (
                value?.map(item => {
                  if (item.path && Link) {
                    return (
                      <RelationWrapper description={item.description} key={item.id}>
                        <Link href={item.path}>
                          {item?.name} <IconChevronRightMedium />
                        </Link>
                      </RelationWrapper>
                    );
                  }
                  if (item.path) {
                    return (
                      <RelationWrapper description={item.description} key={item.id}>
                        <a href={item.path}>
                          {item?.name} <IconChevronRightMedium />
                        </a>
                      </RelationWrapper>
                    );
                  }
                  return <span key={item.id}>{item?.name}</span>;
                })
              ) : (
                <>
                  {value ? (
                    value
                  ) : (
                    <Txt as="span" variant="caption" tone="muted">
                      n/a
                    </Txt>
                  )}
                </>
              )}
            </dd>
          </React.Fragment>
        );
      })}
    </dl>
  );
}

type RelationWrapperProps = {
  description?: React.ReactNode;
  children?: React.ReactNode;
};

function RelationWrapper({ description, children }: RelationWrapperProps) {
  return description ? (
    <HoverCard>
      <HoverCardTrigger render={React.isValidElement(children) ? (children as React.ReactElement) : undefined} />
      <HoverCardContent className="max-w-60 text-center">{description}</HoverCardContent>
    </HoverCard>
  ) : (
    children
  );
}
