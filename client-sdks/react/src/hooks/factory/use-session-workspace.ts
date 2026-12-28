import type { LiveSessionResponse } from '@mastra/client-js';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

import { useFactoryWeb } from './context';
import {
  normalizePlanPath,
  planFileQueryOptions,
  usePlanFile,
  useWorkspaceRenderedListing,
  voiceSettingsQueryOptions,
} from './use-factory-web';

/** Voice input for a session's composer: whether it is set up, and its two ways to dictate. */
export interface SessionVoiceValue {
  /** The project has no voice model set up. */
  needsSetup: boolean;
  transcribe(clip: Blob): Promise<{ text: string }>;
  startLiveSession(): Promise<LiveSessionResponse>;
}

/** A project's voice input, once its voice settings are read; absent before that and without a project. */
export function useSessionVoice(factoryProjectId: string | undefined): SessionVoiceValue | undefined {
  const web = useFactoryWeb();
  const { data: settings } = useQuery({
    ...voiceSettingsQueryOptions(web, factoryProjectId ?? ''),
    enabled: Boolean(factoryProjectId),
  });
  const needsSetup = settings ? settings.effective === null : undefined;
  return useMemo(
    () =>
      needsSetup === undefined
        ? undefined
        : {
            needsSetup,
            transcribe: (clip: Blob) => web.transcribe(clip, factoryProjectId),
            startLiveSession: () => web.liveVoiceSession(factoryProjectId),
          },
    [needsSetup, web, factoryProjectId],
  );
}

/** Reads the markdown a `submit_plan` call points at in a session's workspace. Absent without a workspace. */
export function usePlanFileReader(
  workspacePath: string | undefined,
): ((request: { path: string; toolCallId: string }) => Promise<string | undefined>) | undefined {
  const web = useFactoryWeb();
  const queryClient = useQueryClient();
  const read = useCallback(
    async ({ path, toolCallId }: { path: string; toolCallId: string }) =>
      (await queryClient.fetchQuery(planFileQueryOptions(web, workspacePath, path, toolCallId))).content,
    [queryClient, web, workspacePath],
  );
  return workspacePath ? read : undefined;
}

export interface SubmittedPlanFileInput {
  workspacePath: string | undefined;
  /** The path the call names. */
  path: string | undefined;
  toolCallId: string | undefined;
  /** Off when the call carries its plan inline, so there is nothing to read. */
  enabled: boolean;
}

/**
 * The plan file a `submit_plan` call points at. Absolute paths are first resolved against the
 * workspace's `.artifacts` root, or a checkout's. `reading` holds until the file is read or can't be.
 */
export function useSubmittedPlanFile({ workspacePath, path, toolCallId, enabled }: SubmittedPlanFileInput): {
  content: string | undefined;
  reading: boolean;
} {
  const needsRoot = enabled && Boolean(path?.startsWith('/'));
  const rendered = useWorkspaceRenderedListing(workspacePath, '.artifacts', { enabled: needsRoot });
  const rootReadablePath = normalizePlanPath(path, rendered.data?.rootPath);
  const checkout = needsRoot && !rootReadablePath ? path?.match(/\/([^/]+)\/\.artifacts\/[^/]+/)?.[1] : undefined;
  const checkoutRoot = checkout ? `${checkout}/.artifacts` : undefined;
  const checkoutRendered = useWorkspaceRenderedListing(workspacePath, checkoutRoot, {
    enabled: needsRoot && Boolean(checkoutRoot),
  });
  const readablePath = rootReadablePath ?? normalizePlanPath(path, checkoutRendered.data?.rootPath, checkoutRoot);
  const fetchable = enabled && readablePath !== undefined;
  const file = usePlanFile(workspacePath, readablePath, toolCallId, { enabled: fetchable });
  const content = fetchable ? file.data?.content : undefined;
  const hasWorkspace = Boolean(workspacePath);

  const reading =
    enabled &&
    content === undefined &&
    !file.isError &&
    hasWorkspace &&
    ((needsRoot && rendered.isPending) ||
      (needsRoot && Boolean(checkoutRoot) && checkoutRendered.isPending) ||
      (fetchable && file.isPending));

  return { content, reading };
}
