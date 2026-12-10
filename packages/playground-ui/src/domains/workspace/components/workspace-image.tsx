import type { ComponentProps } from 'react';

/** A workspace image file as read: base64 content and its MIME type. */
export interface WorkspaceImageFile {
  content: string;
  mimeType?: string;
}

export interface WorkspaceImageProps extends Omit<ComponentProps<'img'>, 'src'> {
  file: WorkspaceImageFile;
}

/** Stands in for an image that isn't there (yet): its alt text. */
export function WorkspaceImagePlaceholder({ alt }: { alt?: string }) {
  return <span>{alt}</span>;
}

/** Draws an image read from the workspace; a file that is no image shows its alt text. */
export function WorkspaceImage({ file, alt, ...props }: WorkspaceImageProps) {
  if (!file.content || !file.mimeType?.startsWith('image/')) return <WorkspaceImagePlaceholder alt={alt} />;
  return <img src={`data:${file.mimeType};base64,${file.content}`} alt={alt} {...props} />;
}
