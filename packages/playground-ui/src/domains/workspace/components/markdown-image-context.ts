import { createContext } from 'react';
import type { ComponentProps, ComponentType } from 'react';

/** Props the host's image loader gets: the workspace path of an image a markdown file links, and the img props. */
export interface WorkspaceImageSourceProps extends Omit<ComponentProps<'img'>, 'src'> {
  path: string;
}

interface MarkdownImageContextValue {
  /** The markdown file, whose folder relative links start from. */
  filePath: string;
  /** Loads a workspace image. Omit to draw every image as written. */
  WorkspaceImage?: ComponentType<WorkspaceImageSourceProps>;
}

/** Hands the markdown images of a file preview what they need, so the img override stays one stable component. */
export const MarkdownImageContext = createContext<MarkdownImageContextValue | undefined>(undefined);
