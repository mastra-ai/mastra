import { Button } from '@mastra/playground-ui/components/Button';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@mastra/playground-ui/components/Select';
import { SettingsRow } from '@mastra/playground-ui/new/settings';
import { toast } from '@mastra/playground-ui/components/Toaster';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useParams } from 'react-router';
import { useIntakeBindingsQuery, useSaveIntakeBindingMutation } from '../../../../hooks/useIntakeConfig';
import type { IntakeSourceBinding } from '../../factory/services/intake';
import { SourcePicker, sourcePickerItemText } from './IntakeSourcePicker';
import type { SourcePickerItem, SourcePickerProps } from './IntakeSourcePicker';
import { IconArrowRotateCounterClockwise } from '@mastra/playground-ui/icons/central/IconArrowRotateCounterClockwise';
import { useEffect, useState } from 'react';

const UNROUTED = '__unrouted__';

interface Factory {
  id: string;
  name: string;
}

/** The factory a newly added source routes to: the only factory, else the one whose settings are open. */
export function useDefaultIntakeFactoryId(factories: { id: string }[]): string | undefined {
  const { factoryId } = useParams<{ factoryId: string }>();
  if (factories.length === 1) return factories[0].id;
  return factories.some(factory => factory.id === factoryId) ? factoryId : undefined;
}

/**
 * Holds sources added before routes and the default factory are known, and passes each to `route` once they are.
 * Returns the function that queues a source.
 */
export function usePendingAutoRoutes(ready: boolean, route: (sourceId: string) => void) {
  const [pending, setPending] = useState<string[]>([]);
  useEffect(() => {
    if (!ready || pending.length === 0) return;
    setPending([]);
    pending.forEach(route);
  }, [ready, pending, route]);
  return (sourceId: string) => setPending(current => (current.includes(sourceId) ? current : [...current, sourceId]));
}

export function RoutedSourcePicker({
  integrationId,
  routingLabel,
  factories,
  ...picker
}: SourcePickerProps & { integrationId: string; routingLabel: string; factories: Factory[] }) {
  const bindingsQuery = useIntakeBindingsQuery();
  const saveBinding = useSaveIntakeBindingMutation({
    onSaved: () => toast.success(`${routingLabel} routing updated`, { id: `${integrationId}-routing-saved` }),
    onFailed: error => toast.error(error.message, { id: `${integrationId}-routing-failed` }),
  });
  const bindings = bindingsQuery.data;
  const bindingBySource = new Map(
    bindings?.filter(binding => binding.integrationId === integrationId).map(binding => [binding.sourceId, binding]),
  );
  const defaultFactoryId = useDefaultIntakeFactoryId(factories);
  const routeNewSource = (sourceId: string) => {
    if (!defaultFactoryId) return;
    if (factories.some(factory => factory.id === bindingBySource.get(sourceId)?.factoryProjectId)) return;
    saveBinding.mutate({ integrationId, sourceId, factoryProjectId: defaultFactoryId });
  };
  const queueRoute = usePendingAutoRoutes(Boolean(bindings && defaultFactoryId), sourceId => {
    if ((picker.selectedIds ?? []).includes(sourceId)) routeNewSource(sourceId);
  });

  return (
    <>
      <SourcePicker
        {...picker}
        onToggleItem={sourceId => {
          const adding = !(picker.selectedIds ?? []).includes(sourceId);
          picker.onToggleItem(sourceId);
          if (!adding) return;
          if (bindings && defaultFactoryId) routeNewSource(sourceId);
          else queueRoute(sourceId);
        }}
        itemDescription={sourceId => {
          if (!bindings) return undefined;
          const binding = bindingBySource.get(sourceId);
          if (!factories.some(factory => factory.id === binding?.factoryProjectId))
            return "Not routed. This source's issues won't be picked up.";
          return undefined;
        }}
        itemActions={item =>
          bindings && (
            <SourceRoute
              item={item}
              binding={bindingBySource.get(item.id)}
              factories={factories}
              onRoute={factoryProjectId => saveBinding.mutate({ integrationId, sourceId: item.id, factoryProjectId })}
            />
          )
        }
      />
      {bindingsQuery.isError && (
        <SettingsRow label="Routing is unavailable" description="Your source routes could not be loaded.">
          <Button
            size="sm"
            variant="ghost"
            icon={<IconArrowRotateCounterClockwise />}
            onClick={() => void bindingsQuery.refetch()}
          >
            Retry
          </Button>
        </SettingsRow>
      )}
    </>
  );
}

function SourceRoute({
  item,
  binding,
  factories,
  onRoute,
}: {
  item: SourcePickerItem;
  binding: IntakeSourceBinding | undefined;
  factories: Factory[];
  onRoute: (factoryProjectId: string | null) => void;
}) {
  const routedFactory = factories.find(candidate => candidate.id === binding?.factoryProjectId);
  return (
    <Select
      value={routedFactory?.id ?? UNROUTED}
      disabled={factories.length === 0}
      onValueChange={value => onRoute(value === UNROUTED ? null : value)}
    >
      <SelectTrigger
        size="sm"
        aria-label={`Factory for ${sourcePickerItemText(item)}`}
        className="w-auto max-w-full min-w-0"
      >
        <Txt as="span" variant="caption">
          {routedFactory?.name ?? 'Not routed'}
        </Txt>
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={UNROUTED}>Not routed</SelectItem>
        {factories.map(factory => (
          <SelectItem key={factory.id} value={factory.id}>
            {factory.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
