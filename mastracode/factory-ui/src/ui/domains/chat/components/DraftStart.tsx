import { providerDisplayName } from '@mastra/factory/provider-display-name';
import { buttonVariants } from '@mastra/playground-ui/components/Button';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { Notice } from '@mastra/playground-ui/components/Notice';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { IconRobot } from '@mastra/playground-ui/icons/central/IconRobot';
import type { ReactNode } from 'react';
import { useSessionHost } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';

import { MODEL_DEFAULTS_LABELS } from '../../settings/components/models/routing/model-routes';
import { MODEL_DEFAULTS_ANCHORS } from '@mastra/playground-ui/domains/factory/session/thread/chat/services/sessionSettings';
import type { ModelDefaultsAnchor } from '@mastra/playground-ui/domains/factory/session/thread/chat/services/sessionSettings';
import { reservedSpaceClass } from '@mastra/playground-ui/domains/factory/session/thread/workspace-viewer/layout';
import type { DraftModelGuards, MissingCredentialGuard } from '../hooks/useDraftModelGuards';
import { draftPageClass } from '@mastra/playground-ui/domains/factory/card-session';
import { emptyThreadClass } from './EmptyThreadState';

const draftStartClass = 'flex min-w-0 w-full flex-col items-stretch gap-6';

/** The heading centres like any empty thread's; starters and activity keep the page's width and alignment. */
const draftStartContentClass = 'flex w-full max-w-3xl min-w-0 flex-col gap-8 text-left';

/** A new session's empty thread, centred like any other: what to ask, and where to start. Its composer sits below. */
export function DraftStart({
  heading,
  configurationError,
  starters,
  children,
}: {
  heading: ReactNode;
  configurationError: Error | undefined;
  starters?: ReactNode;
  children?: ReactNode;
}) {
  const { location } = useSessionHost();
  const routeErrorNotice = readRouteErrorNotice(location.state);

  return (
    <div className={emptyThreadClass}>
      <div className={draftStartContentClass}>
        <section className={draftStartClass} aria-labelledby="draft-start-heading">
          <Txt as="h2" variant="title" tone="ink" id="draft-start-heading" wrap="balance" className="m-0 text-center">
            {heading}
          </Txt>
          {configurationError && <ConfigurationErrorNotice error={configurationError} />}
          {routeErrorNotice && <Notice variant="destructive">{routeErrorNotice}</Notice>}
          {starters}
        </section>
        {children}
      </div>
    </div>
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

/** Takes a draft's page while no model can run its session: a draft would only fail to start. */
export function DraftModelGuard({
  guards: { defaultsAnchor, missingModel, missingCredential },
}: {
  guards: DraftModelGuards;
}) {
  return (
    // `cqw` in the reserved width measures the nearest container: the main area, as under ChatShell.
    <div className="@container">
      <div className={reservedSpaceClass.page}>
        <div className={draftPageClass}>
          {missingModel && (
            <section className={draftStartClass} aria-label="Model setup required">
              <MissingModelState anchor={defaultsAnchor} />
            </section>
          )}
          {missingCredential && (
            <section className={draftStartClass} aria-label="Provider credential required">
              <MissingCredentialState anchor={defaultsAnchor} guard={missingCredential} />
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

function missingCredentialDescription(guard: MissingCredentialGuard, anchor: ModelDefaultsAnchor): string {
  const providerName = providerDisplayName(guard.provider);
  const requirement = `The default model (${guard.modelId}) needs a credential for ${providerName}.`;
  if (anchor === MODEL_DEFAULTS_ANCHORS.factory) {
    return `${requirement} Ask an org admin to add one under ${MODEL_DEFAULTS_LABELS.factory} in Models settings.`;
  }
  return `${requirement} Add your own key for ${providerName} under ${MODEL_DEFAULTS_LABELS.personal} in Models settings.`;
}

function MissingCredentialState({ anchor, guard }: { anchor: ModelDefaultsAnchor; guard: MissingCredentialGuard }) {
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

function MissingModelState({ anchor }: { anchor: ModelDefaultsAnchor }) {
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
