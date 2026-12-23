import { isImageFile } from '@mastra/react/hooks/workspace';
import { useContext } from 'react';
import type { ComponentProps } from 'react';
import type { ExtraProps } from 'react-markdown';
import { resolveRelativePath } from '../path';
import { MarkdownImageContext } from './markdown-image-context';

/** A markdown image: one linked inside the workspace goes to the host's loader, any other is drawn as written. */
export function MarkdownImage({ node: _node, src, ...props }: ComponentProps<'img'> & ExtraProps) {
  const context = useContext(MarkdownImageContext);
  const imagePath = context && src ? resolveRelativePath(context.filePath, src) : undefined;
  if (!context?.WorkspaceImage || !imagePath || !isImageFile(imagePath)) return <img src={src} {...props} />;
  return <context.WorkspaceImage path={imagePath} {...props} />;
}
