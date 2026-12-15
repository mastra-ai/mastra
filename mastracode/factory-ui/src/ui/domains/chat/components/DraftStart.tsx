import { providerDisplayName } from '@mastra/factory/provider-display-name';
import { buttonVariants } from '@mastra/playground-ui/components/Button';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { Notice } from '@mastra/playground-ui/components/Notice';
import { IconRobot } from '@mastra/playground-ui/icons/central/IconRobot';
import type { ReactNode } from 'react';
import { DraftStart as SharedDraftStart, draftStartClass } from '@mastra/playground-ui/domains/factory';
import { useSessionHost } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';

import { MODEL_DEFAULTS_LABELS } from '../../settings/components/models/routing/model-routes';
import { MODEL_DEFAULTS_ANCHORS } from '@mastra/playground-ui/domains/factory/session/thread/chat/services/sessionSettings';
import type { ModelDefaultsAnchor } from '@mastra/playground-ui/domains/factory/session/thread/chat/services/sessionSettings';
import type { DraftModelGuards, MissingCredentialGuard } from '../hooks/useDraftModelGuards';
import { useGlobalShortcuts } from '@mastra/playground-ui/domains/factory/session/thread/chat/hooks/useGlobalShortcuts';

export function DraftStart({
  heading,
  guards,
  starters,
  children,
}: {
  heading: ReactNode;
  guards: DraftModelGuards;
  starters?: ReactNode;
  children?: ReactNode;
}) {
  useGlobalShortcuts();
  const { location } = useSessionHost();
  const routeErrorNotice = readRouteErrorNotice(location.state);
  const { activeFactory, configurationError } = guards;

  return (
    <SharedDraftStart
      heading={heading}
      blocked={draftBlocked(guards)}
      composer={activeFactory !== undefined}
      notice={configurationError && <ConfigurationErrorNotice error={configurationError} />}
      starters={starters}
      notices={routeErrorNotice && <Notice variant="destructive">{routeErrorNotice}</Notice>}
    >
      {children}
    </SharedDraftStart>
  );
}

function readRouteErrorNotice(state: unknown): string | undefined {
  if (typeof state !== 'object' || state === null || !('routeErrorNotice' in state)) return undefined;
  const { routeErrorNotice } = state;
  return typeof routeErrorNotice === 'string' ? routeErrorNotice : undefined;
}

export function ConfigurationErrorNotice({ error }: { error: Error }) {
  return <Notice variant="destructive">Failed to load session configuration: {error.message}</Notice>;
}

/** Why no session can start here, or undefined while one can. */
function draftBlocked({ activeFactory, defaultsAnchor, missingModel, missingCredential }: DraftModelGuards) {
  if (activeFactory && missingModel) {
    return (
      <section className={draftStartClass} aria-label="Model setup required">
        <MissingModelState factoryId={activeFactory.id} anchor={defaultsAnchor} />
      </section>
    );
  }

  if (activeFactory && missingCredential) {
    return (
      <section className={draftStartClass} aria-label="Provider credential required">
        <MissingCredentialState factoryId={activeFactory.id} anchor={defaultsAnchor} guard={missingCredential} />
      </section>
    );
  }

  return undefined;
}

function missingCredentialDescription(guard: MissingCredentialGuard, anchor: ModelDefaultsAnchor): string {
  const providerName = providerDisplayName(guard.provider);
  const requirement = `The default model (${guard.modelId}) needs a credential for ${providerName}.`;
  if (anchor === MODEL_DEFAULTS_ANCHORS.factory) {
    return `${requirement} Ask an org admin to add one under ${MODEL_DEFAULTS_LABELS.factory} in Models settings.`;
  }
  return `${requirement} Add your own key for ${providerName} under ${MODEL_DEFAULTS_LABELS.personal} in Models settings.`;
}

function MissingCredentialState({
  factoryId,
  anchor,
  guard,
}: {
  factoryId: string;
  anchor: ModelDefaultsAnchor;
  guard: MissingCredentialGuard;
}) {
  const { LinkComponent, links } = useSessionHost();
  return (
    <EmptyState
      as="h2"
      iconSlot={<IconRobot />}
      titleSlot={`You don't have access to ${providerDisplayName(guard.provider)}`}
      descriptionSlot={missingCredentialDescription(guard, anchor)}
      actionSlot={
        <LinkComponent href={links.settings('models', anchor)} className={buttonVariants({ variant: 'primary' })}>
          Open Models settings
        </LinkComponent>
      }
    />
  );
}

function MissingModelState({ factoryId, anchor }: { factoryId: string; anchor: ModelDefaultsAnchor }) {
  const { LinkComponent, links } = useSessionHost();
  return (
    <EmptyState
      as="h2"
      iconSlot={<IconRobot />}
      titleSlot="No model available"
      descriptionSlot={
        anchor === MODEL_DEFAULTS_ANCHORS.factory
          ? `Chats in this Factory run on the organization's keys. Ask an org admin to connect a provider or choose a model under ${MODEL_DEFAULTS_LABELS.factory} in Models settings.`
          : `Chats in this Factory run on your own keys. Connect a provider or choose a model under ${MODEL_DEFAULTS_LABELS.personal} in Models settings.`
      }
      actionSlot={
        <LinkComponent href={links.settings('models', anchor)} className={buttonVariants({ variant: 'primary' })}>
          Open Models settings
        </LinkComponent>
      }
    />
  );
}
