import { createContext, useContext } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import type { Components, ExtraProps } from 'react-markdown';
import { KnowledgePageLink } from '../../knowledge/knowledge-links';
import { isRecord } from '../../messages/signal-data';
import type { ListEntry, NoteSummary, PageSummary, RefIds } from './knowledge-card-data';
import { str } from './knowledge-card-data';
import {
  KNOWLEDGE_REF_PROPERTY,
  KNOWLEDGE_WHOLE_REF_PROPERTY,
  remarkKnowledgeLinks,
} from '@/domains/knowledge/lib/remarkKnowledgeLinks';
import { MarkdownRenderer } from '@/ds/components/MarkdownRenderer';
import { Metadata } from '@/ds/components/Metadata';
import { Txt } from '@/ds/components/Txt';

/** The numbered lines of a part read: a window, or each match, under the range it covers. */
export function ReadLines({ page }: { page: unknown }) {
  if (!isRecord(page)) return null;
  const parts = Array.isArray(page.matches)
    ? page.matches.filter(isRecord).map(match => str(match.lines))
    : [str(page.lines)];
  const lines = parts.filter((part): part is string => part !== undefined);
  if (!lines.length) return null;
  return (
    <Txt as="p" variant="meta" font="mono" wrap="pre">
      {lines.join('\n⋯\n')}
    </Txt>
  );
}

const where = (page: PageSummary) => page.address ?? page.scope;

export function PageLink({ page }: { page: PageSummary }) {
  return <KnowledgePageLink pageId={page.id}>{page.name}</KnowledgePageLink>;
}

export function Meta({ children }: { children: ReactNode }) {
  return (
    <Txt as="span" variant="meta" tone="muted" truncate>
      {children}
    </Txt>
  );
}

export function PageLine({ page, linked = true }: { page: PageSummary; linked?: boolean }) {
  const scope = where(page);
  return (
    <div className="flex min-w-0 items-baseline gap-2">
      <Txt as="span" variant="label">
        {linked ? <PageLink page={page} /> : page.name}
      </Txt>
      {page.ref ? <Meta>{page.ref}</Meta> : scope ? <Meta>{page.key ? `${scope}#${page.key}` : scope}</Meta> : null}
    </div>
  );
}

const MENTION_LINK_CLASS = 'text-foreground underline decoration-dotted underline-offset-2 hover:decoration-solid';

const BodyRefs = createContext<RefIds>(new Map());

/** A `[[ref]]` in a card body: a link when the result resolves it, the ref as quiet text when not. */
function BodyRef({ node, ...props }: ComponentProps<'span'> & ExtraProps) {
  const refIds = useContext(BodyRefs);
  const raw = node?.properties[KNOWLEDGE_REF_PROPERTY];
  if (typeof raw !== 'string') return <span {...props} />;
  const ref = raw.trim();
  // `[[a|b]]`: a page answering to the whole text `a|b` wins over page `a` labeled `b`.
  const whole = node?.properties[KNOWLEDGE_WHOLE_REF_PROPERTY];
  const wholeId = typeof whole === 'string' ? refIds.get(whole) : undefined;
  const pageId = wholeId ?? refIds.get(ref);
  return pageId ? (
    <KnowledgePageLink pageId={pageId} className={MENTION_LINK_CLASS}>
      {wholeId ? whole : props.children}
    </KnowledgePageLink>
  ) : (
    <span className="text-foreground" data-testid="knowledge-unresolved-mention">
      {props.children}
    </span>
  );
}

const BODY_REMARK_PLUGINS = [remarkKnowledgeLinks];
const BODY_COMPONENTS: Components = { span: BodyRef };

export function Body({ markdown, refIds = new Map() }: { markdown: string; refIds?: RefIds }) {
  return (
    <div className="max-h-64 overflow-auto rounded-md border border-border p-2" data-testid="knowledge-tool-body">
      <BodyRefs.Provider value={refIds}>
        <MarkdownRenderer remarkPlugins={BODY_REMARK_PLUGINS} components={BODY_COMPONENTS}>
          {markdown}
        </MarkdownRenderer>
      </BodyRefs.Provider>
    </div>
  );
}

const MENTION = /\[\[([^\]]+)\]\]/g;

/** A note's text with each resolved `[[Page Name]]` linking to its page; unresolved names stay plain. */
export function NoteText({ note }: { note: NoteSummary }) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of note.text.matchAll(MENTION)) {
    const ref = (match[1] ?? '').trim();
    // Own string values only: `[[constructor]]` must not read Object.prototype.
    const mentioned = note.mentions && Object.hasOwn(note.mentions, ref) ? note.mentions[ref] : undefined;
    const pageId = typeof mentioned === 'string' ? mentioned : undefined;
    parts.push(note.text.slice(last, match.index));
    parts.push(
      pageId ? (
        <KnowledgePageLink key={match.index} pageId={pageId} className={MENTION_LINK_CLASS}>
          {ref}
        </KnowledgePageLink>
      ) : (
        <span key={match.index} className="text-foreground" data-testid="knowledge-unresolved-mention">
          {ref}
        </span>
      ),
    );
    last = match.index + match[0].length;
  }
  parts.push(note.text.slice(last));
  return <>{parts}</>;
}

export function NoteList({ notes }: { notes: NoteSummary[] }) {
  return (
    <ul className="flex flex-col gap-1">
      {notes.map(note => (
        <li key={note.id} className="flex flex-col">
          <Txt as="span" variant="body-sm">
            <NoteText note={note} />
          </Txt>
          {note.page || note.author ? (
            <Meta>
              <Metadata singleLine>
                {note.page && (
                  <Metadata.Item>
                    <PageLink page={note.page} />
                  </Metadata.Item>
                )}
                {note.author && <Metadata.Item className="shrink-0">{note.author}</Metadata.Item>}
              </Metadata>
            </Meta>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

const DEPTH_INDENT = ['', 'pl-4', 'pl-8'] as const;

/** A `knowledge_list` result as an indented tree: each name links to its page (scopes to their scope page), with its ref and child count. */
export function ListTree({ entries }: { entries: ListEntry[] }) {
  return (
    <ul className="flex max-h-64 flex-col gap-1 overflow-auto" data-testid="knowledge-list-entries">
      {entries.map((entry, index) => (
        <li
          key={`${entry.ref}-${index}`}
          className={`flex min-w-0 flex-col ${DEPTH_INDENT[Math.min(Math.max(entry.depth, 1), 3) - 1]}`}
        >
          <div className="flex min-w-0 items-baseline gap-2">
            <Txt as="span" variant="label" truncate>
              <KnowledgePageLink pageRef={entry.ref}>{entry.name}</KnowledgePageLink>
            </Txt>
            {entry.ref !== entry.name ? <Meta>{entry.ref}</Meta> : null}
            {entry.children ? (
              <Meta>
                {entry.children} {entry.children === 1 ? 'child' : 'children'}
              </Meta>
            ) : null}
          </div>
          {entry.description ? <Meta>{entry.description}</Meta> : null}
        </li>
      ))}
    </ul>
  );
}
