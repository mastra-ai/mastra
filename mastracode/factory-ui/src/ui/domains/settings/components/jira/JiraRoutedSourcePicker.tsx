import { Button } from '@mastra/playground-ui/components/Button';
import { SettingsRow } from '@mastra/playground-ui/new/settings';
import { toast } from '@mastra/playground-ui/components/Toaster';
import { useAddIntakeBindingMutation, useIntakeBindingsQuery } from '../../../../../hooks/useIntakeConfig';
import type { IntakeSourceBinding } from '../../../factory/services/intake';
import { SourcePicker, sourcePickerItemText } from '../IntakeSourcePicker';
import type { SourcePickerProps } from '../IntakeSourcePicker';
import { useDefaultIntakeFactoryId, usePendingAutoRoutes } from '../IntakeSourceRouting';
import { JiraSourceRoutes } from './JiraSourceRoutes';
import { jiraBindingsFor, routingErrorMessage } from './routing';
import type { Factory } from './routing';
import { IconArrowRotateCounterClockwise } from '@mastra/playground-ui/icons/central/IconArrowRotateCounterClockwise';

function projectNote(bindings: IntakeSourceBinding[]): string | undefined {
  if (bindings.length === 0) return "Not routed. This project's issues won't be picked up.";
  if (bindings.length > 1) return 'Labelled factories take matching issues first, in the order they were added.';
  return undefined;
}

/**
 * Selected Jira projects with their routing. Unlike other providers, one Jira
 * project can feed several factories: each takes either all issues or only the
 * issues carrying its labels.
 */
export function JiraRoutedSourcePicker({ factories, ...picker }: SourcePickerProps & { factories: Factory[] }) {
  const bindingsQuery = useIntakeBindingsQuery();
  const bindings = bindingsQuery.data;
  const defaultFactoryId = useDefaultIntakeFactoryId(factories);
  const addBinding = useAddIntakeBindingMutation({
    onSaved: () => toast.success('Jira routing updated', { id: 'jira-routing-saved' }),
    onFailed: error => toast.error(routingErrorMessage(error, factories), { id: 'jira-routing-failed' }),
  });
  const routeNewProject = (sourceId: string) => {
    if (!bindings || !defaultFactoryId) return;
    const routed = jiraBindingsFor(bindings, sourceId).some(binding =>
      factories.some(factory => factory.id === binding.factoryProjectId),
    );
    if (routed) return;
    addBinding.mutate({ integrationId: 'jira', sourceId, factoryProjectId: defaultFactoryId, labels: null });
  };
  const queueRoute = usePendingAutoRoutes(Boolean(bindings && defaultFactoryId), sourceId => {
    if ((picker.selectedIds ?? []).includes(sourceId)) routeNewProject(sourceId);
  });

  return (
    <>
      <SourcePicker
        {...picker}
        onToggleItem={sourceId => {
          const adding = !(picker.selectedIds ?? []).includes(sourceId);
          picker.onToggleItem(sourceId);
          if (!adding) return;
          if (bindings && defaultFactoryId) routeNewProject(sourceId);
          else queueRoute(sourceId);
        }}
        itemDescription={sourceId => bindings && projectNote(jiraBindingsFor(bindings, sourceId))}
        itemDetails={item =>
          bindings && (
            <JiraSourceRoutes
              sourceId={item.id}
              project={sourcePickerItemText(item)}
              bindings={jiraBindingsFor(bindings, item.id)}
              factories={factories}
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
