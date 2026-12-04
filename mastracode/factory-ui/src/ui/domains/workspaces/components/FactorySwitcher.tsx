import { DropdownMenu } from '@mastra/playground-ui/components/DropdownMenu';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { SkeletonText } from '@mastra/playground-ui/components/Skeleton';
import { Factory as FactoryIcon } from 'lucide-react';
import { Link, useLocation, useParams } from 'react-router';
import { useFactoriesQuery, useFactoryQuery } from '../../../../hooks/useFactories';
import { factorySwitchPath } from '../services/factoryPaths';
import { useLastKnownFactoryName } from '../../../layouts/navMemory';
import { IconCheckmark2Medium } from '@mastra/playground-ui/icons/central/IconCheckmark2Medium';
import { IconChevronDownMedium } from '@mastra/playground-ui/icons/central/IconChevronDownMedium';

export function FactorySwitcher() {
  const { factoryId } = useParams<{ factoryId: string }>();
  const location = useLocation();
  const factoriesQuery = useFactoriesQuery();
  const activeFactoryQuery = useFactoryQuery(factoryId);
  const factories = factoriesQuery.data ?? [];
  const activeFactory = activeFactoryQuery.data;
  // While the Factory loads, its name as it was last time, so the header reads the same on reload.
  const name = useLastKnownFactoryName(factoryId, activeFactory?.name);

  if (factories.length === 1) {
    return (
      <div className="h-control-sm text-label [&>svg]:size-icon-sm flex min-w-0 items-center gap-1 [&>svg]:shrink-0">
        <FactoryIcon aria-hidden />
        <Txt tone="ink" as="span" variant="caption" className="min-w-0 truncate">
          {factories[0].name}
        </Txt>
      </div>
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenu.Trigger
        id="factory-switcher-trigger"
        type="button"
        aria-label="Select factory"
        variant="ghost"
        size="sm"
        className="-ml-[calc(var(--control-px)-2px)] min-w-0 gap-1"
      >
        <FactoryIcon />
        {factoryId && activeFactoryQuery.isPending && !name ? (
          <span role="status" aria-label="Loading factory" className="min-w-0">
            <SkeletonText line="text-caption" className="h-3 w-24 motion-reduce:before:animate-none" />
          </span>
        ) : (
          <Txt tone="ink" as="span" variant="caption" className="min-w-0 truncate">
            {name ?? 'Select a factory…'}
          </Txt>
        )}
        <IconChevronDownMedium className="text-muted-foreground size-icon-sm shrink-0" />
      </DropdownMenu.Trigger>
      <DropdownMenu.Content align="start" className="w-64">
        {factories.map(factory => (
          <DropdownMenu.Item key={factory.id} render={<Link to={factorySwitchPath(factory, location)} />}>
            <FactoryIcon />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate">{factory.name}</span>
            </span>
            {factory.id === activeFactory?.id && <IconCheckmark2Medium aria-label="Active factory" />}
          </DropdownMenu.Item>
        ))}
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}
