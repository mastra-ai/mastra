import { diffMarkdown, remarkDiffMarks } from './diff-markdown';
import { MarkdownRenderer } from '@/ds/components/MarkdownRenderer';
import type { MarkdownComponents } from '@/ds/components/MarkdownRenderer';

export interface MarkdownDiffProps {
  before: string;
  after: string;
}

const PLUGINS = [remarkDiffMarks];

const COMPONENTS: MarkdownComponents = {
  // Without the renderer's copy and download: they would export the removed rows and the diff's private markers.
  table: ({ children }) => <table>{children}</table>,
  ins: ({ node: _node, children, ...props }) => (
    <ins className="text-success-indicator underline decoration-1 underline-offset-2" {...props}>
      <span className="sr-only">Added: </span>
      {children}
    </ins>
  ),
  del: ({ node: _node, children, ...props }) => (
    <del className="text-destructive-foreground decoration-1" {...props}>
      <span className="sr-only">Removed: </span>
      {children}
    </del>
  ),
};

export function MarkdownDiff({ before, after }: MarkdownDiffProps) {
  const { markdown } = diffMarkdown(before, after);
  return (
    <MarkdownRenderer remarkPlugins={PLUGINS} components={COMPONENTS}>
      {markdown}
    </MarkdownRenderer>
  );
}
