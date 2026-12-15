import type { ReactNode } from 'react';
import { useRef } from 'react';

import { useWiderThan } from '../../workspace-viewer/hooks/useWiderThan';
import { RAIL_MIN_REM } from '../../workspace-viewer/layout';
import { useOnWorkspaceFilesChanged } from '../../workspace-viewer/useOnWorkspaceFilesChanged';
import { useOnWorkspaceRunCompleted } from '../../workspace-viewer/useOnWorkspaceRunCompleted';
import { DraftSessionStartContext } from '../context/DraftSessionStartContext';
import type { DraftSessionStart } from '../context/DraftSessionStartContext';
import { useSessionHost } from '../context/SessionHostContext';
import { useChatTranscript } from '../context/useChatTranscript';
import { useGlobalShortcuts } from '../hooks/useGlobalShortcuts';
import { useHandoffPrompt } from '../hooks/useHandoffPrompt';
import { GoalPanel } from './GoalPanel';
import { PageTitle } from './PageTitle';
import { SessionChatSurface } from './SessionChatSurface';
import { TeammateSessionLine } from './TeammateSessionLine';
import { ThreadRailLayer } from './ThreadRailLayer';

export function SessionView({
  start,
  openingSession = false,
  emptyState,
  draftStart,
}: {
  start?: DraftSessionStart;
  openingSession?: boolean;
  emptyState: ReactNode;
  /**
   * Drawn instead of the chat until the conversation starts, e.g. a `DraftStart`: the draft's first message
   * then shows in the transcript at once, while its session opens.
   */
  draftStart?: ReactNode;
}) {
  const { workspacePath } = useSessionHost();
  const { transcript } = useChatTranscript();
  const conversationStarted = transcript.entries.some(entry => entry.kind !== 'notice');
  return (
    <SessionEffects workspacePath={workspacePath}>
      <PageTitle />
      <DraftSessionStartContext.Provider value={start}>
        {draftStart && !conversationStarted ? (
          draftStart
        ) : (
          <SessionChatSurface
            secondaryBar={<GoalPanel />}
            emptyState={emptyState}
            openingSession={openingSession}
            composerLabel="Thread composer"
            composerStatus={<TeammateSessionLine />}
            contentOverlay={<ThreadRailSlot />}
          />
        )}
      </DraftSessionStartContext.Provider>
    </SessionEffects>
  );
}

function ThreadRailSlot() {
  const boxRef = useRef<HTMLDivElement>(null);
  const { wider: railFits } = useWiderThan(boxRef, RAIL_MIN_REM);

  return (
    <div ref={boxRef} className="pointer-events-none absolute inset-0">
      {railFits && <ThreadRailLayer />}
    </div>
  );
}

function SessionEffects({ workspacePath, children }: { workspacePath: string | undefined; children: ReactNode }) {
  useGlobalShortcuts();
  useHandoffPrompt();
  const { data } = useSessionHost();
  const { busy, transcript } = useChatTranscript();
  useOnWorkspaceRunCompleted(workspacePath, busy, data.onWorkspaceRunCompleted);
  useOnWorkspaceFilesChanged(workspacePath, transcript.entries, data.onWorkspaceFilesChanged);
  return children;
}
