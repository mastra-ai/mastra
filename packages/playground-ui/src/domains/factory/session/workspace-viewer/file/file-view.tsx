import type { WorkspaceFile } from '@mastra/client-js';
import type { WorkspaceRead } from '@mastra/react/hooks/factory';
import { useMemo, useRef } from 'react';

import { CenteredNote, CenteredSpinner } from '../centered';
import { placeEdit } from '../live-edit/place-edit';
import type { LiveEdit } from '../live-edit/use-live-edit';
import { addedLines } from './added-lines';
import { contentLines } from './content-lines';
import { FileCode } from './file-code';
import { languageForPath } from '@/ds/components/CodeEditor';
import { MarkdownRenderer } from '@/ds/components/MarkdownRenderer';
import { ScrollArea, ScrollAreaViewport } from '@/ds/components/ScrollArea';
import { Txt } from '@/ds/components/Txt';

const NONE_ADDED: ReadonlySet<number> = new Set();
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

export interface FileViewProps {
  path: string;
  file: WorkspaceRead<WorkspaceFile>;
  /** The file's diff against the branch's base, which marks the lines the branch added. */
  patch?: string;
  /** What the agent is changing in this file. */
  liveEdit?: LiveEdit;
  /** Keeps the line the agent writes in view. */
  following: boolean;
  /** The reader scrolled the code up or down. */
  onScrollByHand: () => void;
}

/** What an edit is laid over: a file the agent creates isn't there to read yet. */
function shownContent(file: WorkspaceRead<WorkspaceFile>, liveEdit: LiveEdit | undefined): string | undefined {
  if (file.status === 'ready') return file.value.contentType === 'text' ? (file.value.content ?? '') : undefined;
  return liveEdit?.text.kind === 'write' ? '' : undefined;
}

/** What the pane says while there is no text to show. */
function NoContent({ file }: { file: WorkspaceRead<WorkspaceFile> }) {
  if (file.status === 'failed') return <CenteredNote tone="destructive">{file.message}</CenteredNote>;
  if (file.status !== 'ready') return <CenteredSpinner />;
  return <CenteredNote>This file type can&apos;t be shown as text</CenteredNote>;
}

export function FileView({ path, file, patch, liveEdit, following, onScrollByHand }: FileViewProps) {
  const content = shownContent(file, liveEdit);
  const added = useMemo(
    () => (patch && content !== undefined ? addedLines(patch, contentLines(content)) : NONE_ADDED),
    [patch, content],
  );

  const viewportRef = useRef<HTMLDivElement>(null);
  const language = languageForPath(path);
  const placed = liveEdit && content !== undefined ? placeEdit(content, liveEdit.text, liveEdit.typing) : undefined;
  // The agent's edits only line up with the source, so a page it is working on shows as written.
  const formatted = language === 'markdown' && !placed && !following;
  return (
    <section aria-label="Workspace file viewer" className="flex min-h-0 min-w-0 flex-1 flex-col">
      {file.status === 'ready' && file.value.truncated ? (
        <div className="shrink-0 px-3 pb-2">
          <Txt variant="caption" tone="muted">
            Too large to show in full: this is the start of the file.
          </Txt>
        </div>
      ) : null}
      {content === undefined ? (
        <NoContent file={file} />
      ) : (
        <ScrollArea
          key={path}
          className="min-h-0 flex-1"
          orientation="both"
          mask={{ x: false }}
          onWheel={event => {
            if (event.deltaY !== 0) onScrollByHand();
          }}
          onTouchMove={onScrollByHand}
          onKeyDown={event => {
            if (SCROLL_KEYS.has(event.key)) onScrollByHand();
          }}
          onPointerDown={event => {
            if (event.target instanceof Element && event.target.closest('[data-slot="scroll-area-scrollbar"]')) {
              onScrollByHand();
            }
          }}
        >
          <ScrollAreaViewport ref={viewportRef}>
            {formatted ? (
              <div className="p-3 pb-16">
                <MarkdownRenderer hardWrapped>{content}</MarkdownRenderer>
              </div>
            ) : (
              <FileCode
                path={path}
                content={content}
                language={language}
                added={added}
                edit={placed && liveEdit ? { ...placed, toolCallId: liveEdit.toolCallId } : undefined}
                following={following}
                viewportRef={viewportRef}
              />
            )}
          </ScrollAreaViewport>
        </ScrollArea>
      )}
    </section>
  );
}
