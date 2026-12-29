import type { WorkspaceFile } from '@mastra/client-js';
import type { WorkspaceRead } from '@mastra/react/hooks/factory';
import { useMemo, useRef } from 'react';

import { CenteredNote, CenteredSpinner } from '../centered';
import { addedLines } from './added-lines';
import { contentLines } from './content-lines';
import { FileCode } from './file-code';
import { languageForPath } from '@/ds/components/CodeEditor';
import { MarkdownRenderer } from '@/ds/components/MarkdownRenderer';
import { ScrollArea, ScrollAreaViewport } from '@/ds/components/ScrollArea';
import { Txt } from '@/ds/components/Txt';

const NONE_ADDED: ReadonlySet<number> = new Set();

export interface FileViewProps {
  path: string;
  file: WorkspaceRead<WorkspaceFile>;
  /** The file's diff against the branch's base, which marks the lines the branch added. */
  patch?: string;
}

function shownContent(file: WorkspaceRead<WorkspaceFile>): string | undefined {
  return file.status === 'ready' && file.value.contentType === 'text' ? (file.value.content ?? '') : undefined;
}

/** What the pane says while there is no text to show. */
function NoContent({ file }: { file: WorkspaceRead<WorkspaceFile> }) {
  if (file.status === 'failed') return <CenteredNote tone="destructive">{file.message}</CenteredNote>;
  if (file.status !== 'ready') return <CenteredSpinner />;
  return <CenteredNote>This file type can&apos;t be shown as text</CenteredNote>;
}

export function FileView({ path, file, patch }: FileViewProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const content = shownContent(file);
  const added = useMemo(
    () => (patch && content !== undefined ? addedLines(patch, contentLines(content)) : NONE_ADDED),
    [patch, content],
  );

  const language = languageForPath(path);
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
        <ScrollArea key={path} className="min-h-0 flex-1" orientation="both" mask={{ x: false }}>
          <ScrollAreaViewport ref={viewportRef}>
            {language === 'markdown' ? (
              <div className="p-3 pb-16">
                <MarkdownRenderer hardWrapped>{content}</MarkdownRenderer>
              </div>
            ) : (
              <FileCode path={path} content={content} language={language} added={added} viewportRef={viewportRef} />
            )}
          </ScrollAreaViewport>
        </ScrollArea>
      )}
    </section>
  );
}
