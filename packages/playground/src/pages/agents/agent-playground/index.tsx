import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { Spinner } from '@mastra/playground-ui/components/Spinner';
import { ThreadsPanelProvider } from '@mastra/playground-ui/domains/agents/chat';
import { ActivatedSkillsProvider } from '@mastra/playground-ui/domains/agents/context/activated-skills-context';
import { PermissionDenied } from '@mastra/playground-ui/domains/auth/components/permission-denied';
import { useEntityRequestContext } from '@mastra/playground-ui/domains/request-context/hooks/use-entity-request-context';
import { is401UnauthorizedError, is403ForbiddenError, is404NotFoundError } from '@mastra/playground-ui/utils/errors';
import { useAgent, useAgentVersions, useAgentVersion, useStoredAgent } from '@mastra/react/hooks/agents';
import { useMemory } from '@mastra/react/hooks/memory';
import { useCallback, useMemo, useState } from 'react';
import { useParams } from 'react-router';
import { AgentOverviewPanel } from '@/domains/agents/components/agent-overview-panel/agent-overview-panel';
import { AgentPlaygroundView } from '@/domains/agents/components/agent-playground/agent-playground-view';
import { ThreadsPanelShortcuts } from '@/domains/agents/components/threads-panel-shortcuts';
import { AgentEditFormProvider } from '@/domains/agents/context/agent-edit-form-context';
import { useAgentCmsForm } from '@/domains/agents/hooks/use-agent-cms-form';
import { isCodeBackedAgent } from '@/domains/agents/utils/agent-source';
import { mapAgentResponseToDataSource } from '@/domains/agents/utils/compute-agent-initial-values';
import type { AgentDataSource } from '@/domains/agents/utils/compute-agent-initial-values';
import { getEditorOwnership } from '@/domains/agents/utils/editor-ownership';
import { StudioSessionExpired } from '@/domains/auth/components/studio-session-expired';
import { useEditorSource } from '@/domains/configuration/hooks/use-editor-source';
import { useMastraPlatform } from '@/lib/mastra-platform/hooks/use-mastra-platform';
import { RouteSidePanel } from '@/lib/route-side-panel';

function AgentPlayground() {
  const { agentId } = useParams();
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null);

  const {
    data: codeAgent,
    isLoading: isLoadingCodeAgent,
    error,
  } = useAgent({
    agentId: agentId!,
    requestContext: useEntityRequestContext('agent', agentId!)[0],
    queryOptions: { enabled: Boolean(agentId) },
  });
  const { data: memory } = useMemory({
    agentId: agentId!,
    requestContext: useEntityRequestContext('agent', agentId!)[0],
    queryOptions: { enabled: Boolean(agentId) },
  });
  const editorSource = useEditorSource();
  const { isMastraPlatform, mastraPlatformApiEndpoint, mastraPlatformProjectId } = useMastraPlatform();

  // Fetch versions first — this endpoint returns an empty array for code-only agents
  const { data: versionsData, isLoading: isLoadingVersions } = useAgentVersions({
    agentId,
    params: { orderBy: { direction: 'DESC' } },
    queryOptions: { enabled: Boolean(agentId) },
  });

  // Only fetch stored agent details when versions exist (avoids 404 for code-only agents)
  const hasVersions = (versionsData?.versions?.length ?? 0) > 0;
  const { data: storedAgent, isLoading: isLoadingStoredAgent } = useStoredAgent({
    agentId: agentId!,
    status: 'draft',
    queryOptions: { enabled: Boolean(agentId) && hasVersions },
  });

  const isCodeAgentOverride = isCodeBackedAgent(codeAgent);
  const isCodeSourceAgent = isCodeAgentOverride && editorSource === 'code';
  const isCodeAgentEditable = !getEditorOwnership(isCodeAgentOverride, codeAgent?.editor).isFullyLocked;
  const showCodeModeActions = isCodeSourceAgent && isCodeAgentEditable;
  const canOpenPr = showCodeModeActions && isMastraPlatform && !!mastraPlatformApiEndpoint && !!mastraPlatformProjectId;
  const openPrTitle = canOpenPr ? 'Open a pull request for these JSON changes' : undefined;
  const isLoading = isLoadingCodeAgent || isLoadingVersions || (hasVersions && isLoadingStoredAgent);
  const hasMemory = Boolean(memory?.result);

  // Fetch version data when a specific version is selected
  const { data: versionData } = useAgentVersion({
    agentId: agentId ?? '',
    versionId: selectedVersionId ?? '',
    queryOptions: { enabled: !!agentId && !!selectedVersionId },
  });

  const activeVersionId = storedAgent?.activeVersionId;
  const latestVersion = versionsData?.versions?.[0];
  const hasDraft = !!(latestVersion && latestVersion.id !== activeVersionId);

  // Determine if viewing a previous (non-latest) version
  const isViewingVersion = !!selectedVersionId && !!versionData;
  const isViewingPreviousVersion = isViewingVersion && selectedVersionId !== latestVersion?.id;

  // Switch data source based on selected version
  const dataSource = useMemo<AgentDataSource>(() => {
    if (isViewingVersion && versionData) return versionData;
    if (storedAgent) return storedAgent;
    if (codeAgent) return mapAgentResponseToDataSource(codeAgent);
    return {};
  }, [isViewingVersion, versionData, storedAgent, codeAgent]);

  const {
    form,
    handlePublish,
    handleSaveDraft,
    handleDownloadJson,
    handleOpenPr,
    isSubmitting,
    isSavingDraft,
    isDirty,
  } = useAgentCmsForm({
    mode: 'edit',
    agentId: agentId ?? '',
    dataSource,
    isCodeAgentOverride,
    hasStoredOverride: isCodeAgentOverride && !!storedAgent,
    editorConfig: codeAgent?.editor,
    saveSuccessMessage: isCodeSourceAgent ? 'Saved to filesystem' : undefined,
    onSuccess: () => {},
  });

  const handlePublishVersion = useCallback(async () => {
    if (isViewingPreviousVersion && selectedVersionId) {
      await handlePublish(selectedVersionId);
    } else {
      await handlePublish();
    }
  }, [handlePublish, isViewingPreviousVersion, selectedVersionId]);

  const handleOpenPrClick = useCallback(async () => {
    if (!mastraPlatformApiEndpoint || !mastraPlatformProjectId) return;
    await handleOpenPr({ platformApiEndpoint: mastraPlatformApiEndpoint, projectId: mastraPlatformProjectId });
  }, [handleOpenPr, mastraPlatformApiEndpoint, mastraPlatformProjectId]);

  const handleVersionSelect = useCallback(
    (versionId: string) => {
      // If selecting the latest version, clear the selection (back to editable draft)
      if (versionId === latestVersion?.id) {
        setSelectedVersionId(null);
      } else {
        setSelectedVersionId(versionId);
      }
    },
    [latestVersion?.id],
  );

  if (error && is401UnauthorizedError(error)) {
    return <StudioSessionExpired variant="fill" />;
  }

  if (error && is403ForbiddenError(error)) {
    return <PermissionDenied variant="fill" resource="agents" />;
  }

  if (isLoading) {
    return <Spinner fill />;
  }

  // A 404 is authoritative even if a previous fetch left stale data in the cache.
  if (error && is404NotFoundError(error)) {
    return <div className="py-4 text-center">Agent not found</div>;
  }

  if (error) {
    return <EmptyState tone="error" titleSlot="Failed to load agent" descriptionSlot={error.message} />;
  }

  if (!codeAgent) {
    return <div className="py-4 text-center">Agent not found</div>;
  }

  return (
    <AgentEditFormProvider
      form={form}
      mode="edit"
      agentId={agentId}
      isSubmitting={isSubmitting}
      isSavingDraft={isSavingDraft}
      handlePublish={handlePublish}
      handleSaveDraft={handleSaveDraft}
      isCodeAgentOverride={isCodeAgentOverride}
      isCodeSourceAgent={isCodeSourceAgent}
      readOnly={isViewingPreviousVersion || !isCodeAgentEditable}
      editorConfig={codeAgent?.editor}
    >
      <AgentPlaygroundView
        agentId={agentId!}
        agentName={codeAgent?.name}
        modelVersion={codeAgent?.modelVersion}
        agentVersionId={selectedVersionId ?? latestVersion?.id}
        hasMemory={hasMemory}
        activeVersionId={activeVersionId}
        selectedVersionId={selectedVersionId ?? undefined}
        latestVersionId={latestVersion?.id}
        onVersionSelect={handleVersionSelect}
        isDirty={isDirty}
        isSavingDraft={isSavingDraft}
        isPublishing={isSubmitting}
        hasDraft={hasDraft}
        readOnly={isViewingPreviousVersion || !isCodeAgentEditable}
        isCodeSourceAgent={isCodeSourceAgent}
        showCodeModeActions={showCodeModeActions}
        canOpenPr={canOpenPr}
        openPrTitle={openPrTitle}
        onSaveDraft={handleSaveDraft}
        onPublish={handlePublishVersion}
        onDownloadJson={handleDownloadJson}
        onOpenPr={handleOpenPrClick}
        isViewingPreviousVersion={isViewingPreviousVersion}
      />
      <RouteSidePanel owner="agent-editor-detail" priority={1}>
        <ActivatedSkillsProvider key={agentId}>
          <AgentOverviewPanel agentId={agentId!} />
        </ActivatedSkillsProvider>
      </RouteSidePanel>
    </AgentEditFormProvider>
  );
}

function AgentPlaygroundPage() {
  const { agentId } = useParams();
  return (
    <ThreadsPanelProvider key={agentId}>
      <ThreadsPanelShortcuts />
      <AgentPlayground />
    </ThreadsPanelProvider>
  );
}

export default AgentPlaygroundPage;
