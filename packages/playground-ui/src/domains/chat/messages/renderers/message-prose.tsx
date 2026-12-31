import type { ComponentProps } from 'react';
import { KnowledgePageLink } from '../../knowledge/knowledge-links';
import { useHasKnowledgeLinks, useKnowledgeLinksContext } from '../../knowledge/knowledge-links-context';
import type { UseKnowledgePagePreview } from '../../knowledge/knowledge-links-context';
import {
  KNOWLEDGE_BARE_PROPERTY,
  KNOWLEDGE_REF_PROPERTY,
  remarkKnowledgeChatLinks,
} from '@/domains/knowledge/lib/remarkKnowledgeLinks';
import { MarkdownRenderer } from '@/ds/components/MarkdownRenderer';
import type { MarkdownComponents, MarkdownElementProps, MarkdownRendererProps } from '@/ds/components/MarkdownRenderer';

const REF_LINK_CLASS = 'text-foreground underline underline-offset-2';

/** Text like `localhost:3000#top` looks like an address; it links only if the host finds the page. */
function BareKnowledgeRef({ pageRef }: { pageRef: string }) {
  const { usePagePreview } = useKnowledgeLinksContext();
  return usePagePreview ? <ResolvedBareRef pageRef={pageRef} usePagePreview={usePagePreview} /> : <>{pageRef}</>;
}

function ResolvedBareRef({ pageRef, usePagePreview }: { pageRef: string; usePagePreview: UseKnowledgePagePreview }) {
  const card = usePagePreview({ pageRef });
  return card ? (
    <KnowledgePageLink pageRef={pageRef} className={REF_LINK_CLASS}>
      {pageRef}
    </KnowledgePageLink>
  ) : (
    <>{pageRef}</>
  );
}

function ChatKnowledgeRef({ node, ...props }: ComponentProps<'span'> & MarkdownElementProps) {
  const raw = node?.properties[KNOWLEDGE_REF_PROPERTY];
  if (typeof raw !== 'string') return <span {...props} />;
  const ref = raw.trim();
  if (node?.properties[KNOWLEDGE_BARE_PROPERTY] === 'bare') return <BareKnowledgeRef pageRef={ref} />;
  return (
    <KnowledgePageLink pageRef={ref} className={REF_LINK_CLASS}>
      {props.children}
    </KnowledgePageLink>
  );
}

const CHAT_REMARK_PLUGINS = [remarkKnowledgeChatLinks];
const CHAT_COMPONENTS: MarkdownComponents = { span: ChatKnowledgeRef };

export interface MessageProseProps extends Pick<MarkdownRendererProps, 'size' | 'streaming'> {
  text: string;
}

/**
 * What someone wrote in a chat, whoever wrote it and whichever chat it is: markdown, with references to Knowledge
 * pages as links where the host can open them. `Message` spaces it from the parts around it.
 */
export function MessageProse({ text, size, streaming }: MessageProseProps) {
  const knowledgeLinks = useHasKnowledgeLinks();

  return (
    <MarkdownRenderer
      size={size}
      streaming={streaming}
      remarkPlugins={knowledgeLinks ? CHAT_REMARK_PLUGINS : undefined}
      components={knowledgeLinks ? CHAT_COMPONENTS : undefined}
    >
      {text}
    </MarkdownRenderer>
  );
}
