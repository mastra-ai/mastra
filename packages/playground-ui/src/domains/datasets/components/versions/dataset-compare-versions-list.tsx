import type { DatasetItem } from '@mastra/client-js';
import { CompareVersionInfo } from './compare-version-info';
import { CompareVersionsEmptyCell } from './compare-versions-empty-cell';
import { CompareVersionsLinkCell } from './compare-versions-link-cell';
import { versionInfoConfig } from './version-info-config';
import type { VersionInfoVariant } from './version-info-config';
import { SkeletonRows } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';
import { IconMathEquals } from '@/ds/icons/central/IconMathEquals';
import { IconPencil } from '@/ds/icons/central/IconPencil';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import { transitions } from '@/ds/primitives/transitions';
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

type VersionStatus = 'same' | 'changed' | 'added' | 'removed';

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
                    <CompareVersionsLinkCell
                      href={paths.datasetItemLink(datasetId, id)}
                      className="gap-2"
                      tooltip={versionAVariant ? versionInfoConfig[versionAVariant].tooltip : undefined}
                    >
                      <CompareVersionInfo variant={versionAVariant} version={itemA.datasetVersion} />
                    </CompareVersionsLinkCell>
                  ) : (
                    <div className="flex items-center justify-center">
                      <CompareVersionsEmptyCell
                        red={isANewer}
                        tooltip={isANewer ? 'Deleted in this version' : 'Not present in this version'}
                      />
                    </div>
                  )}
                  {itemB?.datasetVersion ? (
                    <CompareVersionsLinkCell
                      href={paths.datasetItemLink(datasetId, id)}
                      className="gap-2"
                      tooltip={versionBVariant ? versionInfoConfig[versionBVariant].tooltip : undefined}
                    >
                      <CompareVersionInfo variant={versionBVariant} version={itemB.datasetVersion} />
                    </CompareVersionsLinkCell>
                  ) : (
                    <div className="flex items-center justify-center">
                      <CompareVersionsEmptyCell
                        red={!isANewer}
                        tooltip={!isANewer ? 'Deleted in this version' : 'Not present in this version'}
                      />
                    </div>
                  )}
                </>
              ) : (
                <CompareVersionsLinkCell
                  href={paths.datasetItemLink(datasetId, id)}
                  className="col-span-2 gap-2"
                  tooltip={versionInfoConfig.same.tooltip}
                >
                  <CompareVersionInfo variant="same" version={itemB?.datasetVersion} />
                </CompareVersionsLinkCell>
              )}

              {status === 'changed' ? (
                <CompareVersionsLinkCell
                  href={`${paths.datasetItemLink(datasetId, id)}/versions?version=${itemA?.datasetVersion}&compare=${itemB?.datasetVersion}`}
                >
                  Compare
                </CompareVersionsLinkCell>
              ) : (
                <div>
                  <CompareVersionsEmptyCell tooltip="Comparing is available only for changed items" />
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
export const DatasetCompareVersionsListSkeleton = () => (
  <SkeletonRows label="Loading items" className="gap-3 p-3" rowClassName="h-4 w-full" />
);
