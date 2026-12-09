import { isImageFile, isMarkdownFile, isVideoFile, videoMimeType } from '@mastra/react/hooks/workspace';
import type { ComponentType } from 'react';
import { MarkdownImageContext } from './markdown-image-context';
import type { WorkspaceImageSourceProps } from './markdown-image-context';
import { WorkspaceCode } from './workspace-code';
import { WorkspaceJsonPreview } from './workspace-json-preview';
import { MarkdownImage } from './workspace-markdown-image';
import { WorkspaceMarkdownPreview } from './workspace-markdown-preview';
import { languageForPath } from '@/ds/components/CodeEditor/highlight';
import { EmptyState } from '@/ds/components/EmptyState';

export type { WorkspaceImageSourceProps } from './markdown-image-context';

/** A file as read from the workspace. */
export interface WorkspaceFile {
  path: string;
  /** Base64 for images and videos, text otherwise. */
  content: string;
  mimeType?: string;
}

export interface WorkspaceFilePreviewProps {
  file: WorkspaceFile;
  /** Loads the images a markdown file links inside the workspace. Omit to draw them as written. */
  workspaceImage?: ComponentType<WorkspaceImageSourceProps>;
}

const isBinary = (content: string) => content.slice(0, 8000).includes('\0');
const fileName = (path: string) => path.split('/').pop();

/** Shows a file the way its kind reads best: image, video, markdown, JSON or highlighted code. */
export function WorkspaceFilePreview({ file, workspaceImage }: WorkspaceFilePreviewProps) {
  const { path, content, mimeType } = file;

  if (isImageFile(path, mimeType)) {
    return (
      <div className="flex justify-center p-4">
        <img
          src={`data:${mimeType || 'image/png'};base64,${content}`}
          alt={fileName(path)}
          className="max-w-full object-contain"
        />
      </div>
    );
  }
  if (isVideoFile(path, mimeType)) {
    return (
      <div className="flex justify-center p-4">
        <video controls aria-label={fileName(path)} className="max-w-full">
          <source
            src={`data:${videoMimeType(path, mimeType)};base64,${content}`}
            type={videoMimeType(path, mimeType)}
          />
        </video>
      </div>
    );
  }
  if (isBinary(content)) {
    return (
      <EmptyState titleSlot="No preview available" descriptionSlot="This file isn’t text, so it can’t be shown here." />
    );
  }
  if (isMarkdownFile(path)) {
    return (
      <MarkdownImageContext value={{ filePath: path, WorkspaceImage: workspaceImage }}>
        <WorkspaceMarkdownPreview content={content} image={MarkdownImage} />
      </MarkdownImageContext>
    );
  }
  const lang = languageForPath(path);
  if (lang === 'json') return <WorkspaceJsonPreview key={path} path={path} content={content} />;
  return <WorkspaceCode path={path} code={content} lang={lang} />;
}
