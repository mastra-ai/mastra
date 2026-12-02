import type { DatasetItem } from '@mastra/client-js';
import { Badge } from '@/ds/components/Badge';
import { Skeleton } from '@/ds/components/Skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import { Txt } from '@/ds/components/Txt';
import { IconCircleBanSign } from '@/ds/icons/central/IconCircleBanSign';
import { IconMathEquals } from '@/ds/icons/central/IconMathEquals';
import { IconPencil } from '@/ds/icons/central/IconPencil';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import { focusRing, transitions } from '@/ds/primitives/transitions';
import { useLinkComponent } from '@/lib/framework';
import { cn } from '@/utils/cn';

export interface DatasetCompareVersionsListProps {
  versionA: number;
  versionB: number;
  /** The dataset's items as of version A, as the host loaded them. */
  itemsA: DatasetItem[];
  /** The dataset's items as of version B. */
  itemsB: DatasetItem[];
}

/** Every item of either version, newest first, each once. */
function unionOfItems(itemsA: DatasetItem[], itemsB: DatasetItem[]) {
  const seen = new Map<string, { id: string; datasetId: string; createdAt: Date }>();
  for (const item of [...itemsA, ...itemsB]) {
    if (!seen.has(item.id))
      seen.set(item.id, { id: item.id, datasetId: item.datasetId, createdAt: new Date(item.createdAt) });
  }
  return [...seen.values()].toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

const versionInfoConfig = {
  added: {
    badgeVariant: 'info' as const,
    borderColor: 'border-info-edge',
    icon: <IconPlusMedium />,
    tooltip: 'Added in this version',
  },
  changed: {
    badgeVariant: 'warning' as const,
    borderColor: 'border-warning-edge',
    icon: <IconPencil />,
    tooltip: 'Changed in this version',
  },
  same: {
    badgeVariant: 'success' as const,
    borderColor: 'border-success-edge',
    icon: <IconMathEquals />,
    tooltip: 'Same in both versions',
  },
};

type VersionInfoVariant = keyof typeof versionInfoConfig;
type VersionStatus = 'same' | 'changed' | 'added' | 'removed';

function EmptyCell({ red = false, tooltip }: { red?: boolean; tooltip: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span />}
        role="img"
        tabIndex={0}
        aria-label={tooltip}
        className={cn('rounded', focusRing)}
      >
        <IconCircleBanSign
          className={cn('size-icon-lg text-subtle-foreground', {
            'text-destructive-foreground': red,
          })}
        />
      </TooltipTrigger>
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  );
}

function LinkCell({
  href,
  tooltip,
  className,
  children,
}: {
  href: string;
  tooltip?: string;
  className?: string;
  children: React.ReactNode;
}) {
  const { Link } = useLinkComponent();
  const link = (
    <Link
      href={href}
      className={cn(
        'flex w-full items-center justify-center gap-4 rounded-lg px-3 py-2 text-left hover:bg-fill-subtle',
        transitions.colors,
        focusRing,
        className,
      )}
    >
      {children}
    </Link>
  );

  if (tooltip === undefined) return link;

  return (
    <Tooltip>
      <TooltipTrigger render={link} />
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  );
}

function VersionInfo({ variant, version }: { variant?: VersionInfoVariant; version?: number }) {
  if (!variant) {
    return (
      <Txt as="span" tone="muted">
        v. {version}
      </Txt>
    );
  }
  const { badgeVariant, icon, tooltip } = versionInfoConfig[variant];
  return (
    <div className="grid grid-cols-[1fr_auto]">
      {version !== undefined && (
        <Txt as="span" tone="muted" className="flex min-w-16 justify-end pr-3">
          v. {version}
        </Txt>
      )}
      <span className="inline-flex" role="img" aria-label={tooltip}>
        <Badge variant={badgeVariant} size="xs" icon={icon} />
      </span>
    </div>
  );
}

function getStatus(itemA?: DatasetItem, itemB?: DatasetItem): VersionStatus {
  if (itemA && itemB && itemA.datasetVersion === itemB.datasetVersion) return 'same';
  if (itemA && itemB && itemA.datasetVersion !== itemB.datasetVersion) return 'changed';
  if (itemA) return 'added';
  return 'removed';
}

function getVersionInfoVariant({
  otherVersionExists,
  status,
  isNewer,
}: {
  otherVersionExists: boolean;
  status: VersionStatus;
  isNewer: boolean;
}): VersionInfoVariant | undefined {
  if (!otherVersionExists && isNewer) return 'added';
  if (status === 'changed' && isNewer) return 'changed';
  return undefined;
}

/** The items of two versions side by side: what was added, changed, removed or kept. */
export function DatasetCompareVersionsList({ versionA, versionB, itemsA, itemsB }: DatasetCompareVersionsListProps) {
  const { paths } = useLinkComponent();
  const isANewer = versionA > versionB;
  const allItems = unionOfItems(itemsA, itemsB);
  const itemsAMap = new Map(itemsA.map(item => [item.id, item]));
  const itemsBMap = new Map(itemsB.map(item => [item.id, item]));
  return (
    <div className="overflow-y-auto">
      <ul className="grid content-start">
        {allItems.map(({ id, datasetId }) => {
          const itemA = itemsAMap.get(id);
          const itemB = itemsBMap.get(id);
          const status = getStatus(itemA, itemB);
          const versionAVariant = getVersionInfoVariant({
            otherVersionExists: itemB !== undefined,
            status,
            isNewer: isANewer,
          });
          const versionBVariant = getVersionInfoVariant({
            otherVersionExists: itemA !== undefined,
            status,
            isNewer: !isANewer,
          });

          return (
            <li
              key={id}
              className={cn(
                'text-foreground',
                'grid grid-cols-[1fr_1fr_1fr_10rem] gap-3 overflow-hidden rounded-lg border border-transparent border-t-border px-3 py-[3px] pb-[2px] first:border-t-transparent',
                transitions.colors,
              )}
            >
              <Txt as="p" variant="body" tone="faint" className="truncate py-[0.6rem]">
                {id}
              </Txt>
              {status !== 'same' ? (
                <>
                  {itemA?.datasetVersion ? (
                    <LinkCell
                      href={paths.datasetItemLink(datasetId, id)}
                      className="gap-2"
                      tooltip={versionAVariant ? versionInfoConfig[versionAVariant].tooltip : undefined}
                    >
                      <VersionInfo variant={versionAVariant} version={itemA.datasetVersion} />
                    </LinkCell>
                  ) : (
                    <div className="flex items-center justify-center">
                      <EmptyCell
                        red={isANewer}
                        tooltip={isANewer ? 'Deleted in this version' : 'Not present in this version'}
                      />
                    </div>
                  )}
                  {itemB?.datasetVersion ? (
                    <LinkCell
                      href={paths.datasetItemLink(datasetId, id)}
                      className="gap-2"
                      tooltip={versionBVariant ? versionInfoConfig[versionBVariant].tooltip : undefined}
                    >
                      <VersionInfo variant={versionBVariant} version={itemB.datasetVersion} />
                    </LinkCell>
                  ) : (
                    <div className="flex items-center justify-center">
                      <EmptyCell
                        red={!isANewer}
                        tooltip={!isANewer ? 'Deleted in this version' : 'Not present in this version'}
                      />
                    </div>
                  )}
                </>
              ) : (
                <LinkCell
                  href={paths.datasetItemLink(datasetId, id)}
                  className="col-span-2 gap-2"
                  tooltip={versionInfoConfig.same.tooltip}
                >
                  <VersionInfo variant="same" version={itemB?.datasetVersion} />
                </LinkCell>
              )}

              {status === 'changed' ? (
                <LinkCell
                  href={`${paths.datasetItemLink(datasetId, id)}/versions?version=${itemA?.datasetVersion}&compare=${itemB?.datasetVersion}`}
                >
                  Compare
                </LinkCell>
              ) : (
                <div>
                  <EmptyCell tooltip="Comparing is available only for changed items" />
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** The list's place while the host loads the items of both versions. */
export function DatasetCompareVersionsListSkeleton() {
  return (
    <div role="status" aria-label="Loading items" className="grid content-start gap-3 p-3">
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-full" />
    </div>
  );
}
