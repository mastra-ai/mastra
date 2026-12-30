import { splitFrontmatter } from './frontmatter';
import { CodeBlock } from '@/ds/components/CodeBlock';
import { MarkdownRenderer } from '@/ds/components/MarkdownRenderer';
import type { MarkdownComponents } from '@/ds/components/MarkdownRenderer';

/** Renders a markdown file, showing any leading YAML frontmatter as a code block above the body. */
export function WorkspaceMarkdownPreview({ content, image }: { content: string; image?: MarkdownComponents['img'] }) {
  const { frontmatter, body } = splitFrontmatter(content);

  return (
    <>
      {frontmatter !== null && (
        <div data-testid="workspace-frontmatter" className="border-b border-border">
          <CodeBlock code={frontmatter} lang="yaml" overflow="wrap" flush />
        </div>
      )}
      <div className="p-4">
        <MarkdownRenderer hardWrapped components={image ? { img: image } : undefined}>
          {body}
        </MarkdownRenderer>
      </div>
    </>
  );
}
