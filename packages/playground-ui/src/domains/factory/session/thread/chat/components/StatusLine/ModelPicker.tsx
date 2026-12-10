import type { ModelPack, ModelSelectionRequest } from '@internal/factory-contract';
import type { ReactNode } from 'react';
import type { ChatSessionContextApi } from '../../context/ChatSessionContext';
import { useSessionHost } from '../../context/SessionHostContext';
import { useChatConnection } from '../../context/useChatConnection';
import { useChatModelCatalog, useChatModelFactoryId } from '../../context/useChatModelCatalog';
import { useChatModels } from '../../context/useChatModels';

import { useChatSessionContext } from '../../context/useChatSessionContext';
import { useOptionalChatThinking } from '../../context/useChatThinking';
import { useModelCredential } from '../../hooks/useModelCredential';
import { sessionDefaultsAnchor } from '../../services/sessionSettings';
import { ModelCredential } from './ModelCredential';
import { ModelCredentialSummary } from './ModelCredentialSummary';
import { ModelProviderMark } from './ModelProviderMark';
import { SessionThinkingIcon } from './SessionThinkingIcon';
import { SessionThinkingSettings } from './SessionThinkingSettings';
import { useOrganizationScopedFactory } from './useOrganizationScopedFactory';
import { useSessionThinking } from './useSessionThinking';
import {
  catalogModelPickerValue,
  findPickerModel,
  ModelPackSection,
  modelPickerProviders,
  ProviderBrandIcon,
} from '@/domains/factory';
import { ModelPicker as SharedModelPicker } from '@/domains/llm';
import { useGatewayCredits } from '@/domains/llm/gateway-credits-context';
import { withGatewayCreditsNotice } from '@/domains/llm/gateway-credits-picker-notice';
import { Metadata } from '@/ds/components/Metadata';
import { Skeleton } from '@/ds/components/Skeleton';
import { toast } from '@/ds/components/Toaster';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import { IconArrowsRepeatRightLeft } from '@/ds/icons/central/IconArrowsRepeatRightLeft';
import { IconKey2 } from '@/ds/icons/central/IconKey2';
import { formatModelName } from '@/utils/model';

function canSwitchModel({
  draftSessionId,
  sessionEnabled,
  modelLockedReason,
}: Pick<ChatSessionContextApi, 'draftSessionId' | 'sessionEnabled' | 'modelLockedReason'>): boolean {
  if (modelLockedReason) return false;
  if (draftSessionId) return true;
  return sessionEnabled;
}

function useModelSwitch() {
  const chatSession = useChatSessionContext();
  const { activeModelId, modelPacks, defaultModelPack, selectedPack, packsRunFirstModelOnly, switching, select } =
    useChatModels();
  const thinking = useOptionalChatThinking();
  const catalog = useChatModelCatalog();
  const models = catalog?.models;
  const modelsError = catalog?.modelsError;
  const defaultPackModelId = defaultModelPack?.models[0]?.modelId;

  const pick = (selection: ModelSelectionRequest, fallbackMessage: string) => {
    if (switching || !select) return;
    void select(selection).catch((cause: unknown) => {
      toast.error(cause instanceof Error ? cause.message : fallbackMessage);
    });
  };

  return {
    models,
    modelsError,
    activeModelId,
    modelPacks,
    defaultModelPack,
    selectedPack,
    packsRunFirstModelOnly,
    modelScope: catalog?.modelScope,
    busy: switching,
    switchable: select !== undefined && canSwitchModel(chatSession),
    locked: switching || (models === undefined && !modelsError),
    canReset:
      chatSession.kind === 'user' &&
      catalog?.modelScope !== 'factory' &&
      defaultModelPack !== undefined &&
      selectedPack?.id !== defaultModelPack.id &&
      Boolean(models?.some(model => model.id === defaultPackModelId)),
    pickModel: (modelId: string) => {
      if (selectedPack || modelId !== activeModelId) {
        pick({ kind: 'model', modelId, thinkingLevel: thinking?.override }, 'Failed to switch model');
      }
    },
    pickPack: (pack: ModelPack) => {
      if (pack.id !== selectedPack?.id) pick({ kind: 'pack', packId: pack.id }, 'Failed to switch model pack');
    },
    resetToDefault: () => pick({ kind: 'default' }, 'Failed to switch model'),
  };
}

type ModelSwitch = ReturnType<typeof useModelSwitch>;

interface ModelMenuProps {
  modelSwitch: ModelSwitch;
  triggerClassName?: string;
  triggerAriaLabel?: string;
  side?: 'top' | 'bottom';
  align?: 'start' | 'end';
  /** Controls under the model list, e.g. the thinking level. */
  settings?: ReactNode;
  /** Keeps the trigger's look but disables it, explaining why in its tooltip. */
  unavailableReason?: string;
  children: ReactNode;
}

const renderProviderIcon = (provider: string) => (
  <ProviderBrandIcon provider={provider} fallback={<IconKey2 className="size-icon-sm" />} />
);

function ModelMenu({
  modelSwitch,
  triggerClassName,
  triggerAriaLabel,
  side,
  align,
  settings,
  unavailableReason,
  children,
}: ModelMenuProps) {
  const {
    models,
    modelScope,
    activeModelId,
    selectedPack,
    modelPacks,
    defaultModelPack,
    packsRunFirstModelOnly,
    canReset,
    locked,
  } = modelSwitch;
  const { LinkComponent, links } = useSessionHost();
  const factoryId = useChatModelFactoryId();
  const organizationScoped = useOrganizationScopedFactory();
  const credits = useGatewayCredits();
  const catalog = models ?? [];
  const selected = catalog.find(option => option.id === activeModelId);
  const selectedProvider = selected?.provider ?? activeModelId?.split('/')[0];
  const value =
    !selectedPack && activeModelId && selectedProvider
      ? catalogModelPickerValue({ id: activeModelId, provider: selectedProvider })
      : undefined;

  return (
    <SharedModelPicker
      providers={withGatewayCreditsNotice(modelPickerProviders(catalog), credits)}
      value={value}
      onValueChange={({ provider, model }) => {
        const modelId = findPickerModel(catalog, { provider, model })?.id;
        if (modelId) modelSwitch.pickModel(modelId);
      }}
      renderProviderIcon={renderProviderIcon}
      header={
        <>
          <ModelCredentialSummary modelId={activeModelId} />
          <ModelPackSection
            packs={modelPacks}
            selectedPackId={selectedPack?.id}
            defaultPackId={defaultModelPack?.id}
            disabled={locked}
            onPick={modelSwitch.pickPack}
            renderProviderIcon={renderProviderIcon}
            note={packsRunFirstModelOnly ? 'Only the first model in each pack runs here.' : undefined}
          />
        </>
      }
      settings={settings}
      addProvider={
        factoryId
          ? {
              // Only organization credentials feed this list, so a personal connection would not show up in it.
              label: organizationScoped ? 'Add an organization credential' : 'Connect a provider',
              render: <LinkComponent href={links.settings('models', sessionDefaultsAnchor(modelScope))} returnHere />,
            }
          : undefined
      }
      reset={canReset ? { label: 'Reset to your default', onClick: modelSwitch.resetToDefault } : undefined}
      busy={locked}
      unavailableReason={unavailableReason}
      side={side}
      align={align}
      triggerClassName={triggerClassName}
      aria-label={triggerAriaLabel}
    >
      {children}
    </SharedModelPicker>
  );
}

function LockedModelMenu({
  modelSwitch,
  lockedReason,
  modelAriaLabel,
  triggerClassName,
  children,
}: Pick<ModelMenuProps, 'modelSwitch' | 'triggerClassName' | 'children'> & {
  lockedReason: string;
  modelAriaLabel: string;
}) {
  const thinking = useSessionThinking(modelSwitch.activeModelId, modelSwitch.busy);
  const modelCredential = useModelCredential(modelSwitch.activeModelId);
  const credentialNote =
    modelCredential &&
    (modelCredential.warning ?? `${modelCredential.credential}: ${modelCredential.holderDescription}`);
  return (
    <ModelMenu
      modelSwitch={modelSwitch}
      triggerAriaLabel={thinking ? `${modelAriaLabel}. Thinking: ${thinking.summary}` : modelAriaLabel}
      triggerClassName={triggerClassName}
      unavailableReason={credentialNote ? `${lockedReason} ${credentialNote}.` : lockedReason}
    >
      {children}
    </ModelMenu>
  );
}

export function ModelPicker() {
  const modelSwitch = useModelSwitch();
  const { models, modelsError, activeModelId, selectedPack, switchable, busy } = modelSwitch;
  const { modelLockedReason } = useChatSessionContext();
  const { status } = useChatConnection();
  const { isLoading, error, fallbackModelId } = useChatModels();
  const { factoryProjectId: factoryId, LinkComponent, links } = useSessionHost();
  const organizationScoped = useOrganizationScopedFactory();

  if (!activeModelId && (isLoading || status === 'connecting')) {
    return (
      <div role="status" aria-label="Loading model" className="flex items-center gap-1.5">
        <Skeleton shape="circle" tone="subtle" className="size-4" />
        <Skeleton data-composer-line-hidden tone="subtle" className="h-3.5 w-20" />
      </div>
    );
  }
  if (!activeModelId && error) {
    return (
      <span className="text-destructive-foreground" aria-label="Model unavailable" title={error.message}>
        Model unavailable
      </span>
    );
  }

  const displayedModelId = fallbackModelId ?? activeModelId;
  const label = activeModelId ? formatModelName(activeModelId) : 'No model';
  const fallbackNotice = fallbackModelId ? `Fallback: ${label} unavailable` : undefined;
  const notConfigured =
    Boolean(activeModelId) && models !== undefined && !models.some(model => model.id === activeModelId);
  const trigger = (
    <>
      <ModelProviderMark modelId={displayedModelId} provider={displayedModelId?.split('/')[0]} />
      <Metadata
        singleLine
        className="max-w-48 max-sm:max-w-28"
        data-composer-line-hidden={notConfigured ? undefined : ''}
      >
        {selectedPack && <Metadata.Item className="shrink-0">{selectedPack.name}</Metadata.Item>}
        <Metadata.Item>{fallbackModelId ? formatModelName(fallbackModelId) : label}</Metadata.Item>
        {notConfigured && <Metadata.Item className="shrink-0">not configured</Metadata.Item>}
      </Metadata>
      {fallbackNotice && (
        <Tooltip>
          <TooltipTrigger render={<span role="img" aria-label={fallbackNotice} className="flex shrink-0" />}>
            <IconArrowsRepeatRightLeft aria-hidden tone="warning" className="size-icon-sm" />
          </TooltipTrigger>
          <TooltipContent>{fallbackNotice}</TooltipContent>
        </Tooltip>
      )}
      <span className="flex shrink-0" data-composer-line-hidden>
        <SessionThinkingIcon modelId={activeModelId} switchingModel={busy} />
      </span>
    </>
  );

  if (modelLockedReason && activeModelId) {
    return (
      <LockedModelMenu
        modelSwitch={modelSwitch}
        lockedReason={modelLockedReason}
        modelAriaLabel={notConfigured ? `Session model, ${label} is not configured` : `Session model: ${label}`}
        triggerClassName={notConfigured ? 'text-destructive-foreground' : undefined}
      >
        {trigger}
      </LockedModelMenu>
    );
  }

  const noModelsToOffer = (models !== undefined || modelsError !== undefined) && !models?.length;
  if (modelsError && noModelsToOffer) {
    const unavailableLabel = `${label}: model list unavailable`;
    return (
      <span className="text-destructive-foreground" aria-label={unavailableLabel} title={modelsError.message}>
        <Metadata>
          <Metadata.Item>{label}</Metadata.Item>
          <Metadata.Item>model list unavailable</Metadata.Item>
        </Metadata>
      </span>
    );
  }
  if (!switchable || noModelsToOffer) {
    if (notConfigured && organizationScoped && factoryId) {
      return (
        <span className="text-destructive-foreground" title={activeModelId}>
          <Metadata>
            <Metadata.Item>{label}</Metadata.Item>
            <Metadata.Item>
              <LinkComponent href={links.settings('models')} className="underline underline-offset-2">
                needs an organization credential
              </LinkComponent>
            </Metadata.Item>
          </Metadata>
        </span>
      );
    }
    return (
      <>
        <ModelCredential />
        <span
          className={notConfigured ? 'text-destructive-foreground' : 'text-muted-foreground'}
          aria-label={notConfigured ? `${label} is not configured` : undefined}
          title={activeModelId}
        >
          <Metadata>
            <Metadata.Item>{label}</Metadata.Item>
            {notConfigured && <Metadata.Item>not configured</Metadata.Item>}
          </Metadata>
        </span>
      </>
    );
  }

  return (
    <ModelMenu
      modelSwitch={modelSwitch}
      triggerAriaLabel={notConfigured ? `Session model, ${label} is not configured` : 'Session model'}
      triggerClassName={notConfigured ? 'text-destructive-foreground' : undefined}
      settings={<SessionThinkingSettings modelId={activeModelId} switchingModel={busy} />}
    >
      {trigger}
    </ModelMenu>
  );
}

export function ChangeModelAction() {
  const modelSwitch = useModelSwitch();
  if (!modelSwitch.switchable || !modelSwitch.models?.length) return null;
  return (
    <ModelMenu modelSwitch={modelSwitch} side="bottom" align="start">
      Change model
    </ModelMenu>
  );
}
