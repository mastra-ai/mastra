import { createContext, useContext, useEffect, useMemo, useRef } from 'react';
import type { ComponentProps, ReactNode } from 'react';

import { bodyHeadings } from '../lib/bodyHeadings';
import { scopeTitle } from '../lib/pageAddress';
import { pageKindLabel } from '../lib/pageKind';
import {
  KNOWLEDGE_NOTE,
  KNOWLEDGE_PAGE_ARTICLE,
  KNOWLEDGE_PAGE_ASIDE,
  KNOWLEDGE_PAGE_BADGES,
  KNOWLEDGE_PAGE_BODY,
  KNOWLEDGE_PAGE_HEADER,
  KNOWLEDGE_PAGE_MAIN,
  KNOWLEDGE_PEEK_BODY,
  KNOWLEDGE_PEEK_COUNTS,
  KNOWLEDGE_PEEK_PREVIEW,
} from '../lib/pageLayout';
import { bodyLinks, knowledgePageRefIndex, noteMentionTarget, resolveKnowledgeBodyLink } from '../lib/pageRefs';
import type { KnowledgePageRefIndex } from '../lib/pageRefs';
import { KnowledgePagesByRef } from '../lib/pagesByRefContext';
import { parseRecordSegments } from '../lib/recordText';
import {
  KNOWLEDGE_LABEL_PROPERTY,
  KNOWLEDGE_REF_PROPERTY,
  remarkKeepLineBreaks,
  remarkKnowledgeLinks,
} from '../lib/remarkKnowledgeLinks';
import type {
  KnowledgeActivityAction,
  KnowledgePageActivityPayload,
  KnowledgeNotePayload,
  KnowledgePagePayload,
  KnowledgePinPayload,
} from '../pageTypes';
import { KnowledgeSourceIcon } from './KnowledgeSourceIcon';
import { KnowledgeTooltip } from './KnowledgeTooltip';

import { Badge } from '@/ds/components/Badge';
import { Breadcrumb, Crumb } from '@/ds/components/Breadcrumb';
import { Button } from '@/ds/components/Button';
import { DataKeysAndValues } from '@/ds/components/DataKeysAndValues';
import { MarkdownRenderer } from '@/ds/components/MarkdownRenderer';
import type { MarkdownComponents, MarkdownElementProps } from '@/ds/components/MarkdownRenderer';
import { Metadata } from '@/ds/components/Metadata';
import { RelativeTimestamp } from '@/ds/components/RelativeTimestamp';
import { ScrollArea } from '@/ds/components/ScrollArea';
import { Txt } from '@/ds/components/Txt';
import { IconArrowLeft } from '@/ds/icons/central/IconArrowLeft';
import { IconArrowRight } from '@/ds/icons/central/IconArrowRight';
import { IconPin } from '@/ds/icons/central/IconPin';

const ACTIVITY_LABELS: Record<KnowledgeActivityAction, string> = {
  'scope-created': 'Scope created',
  'page-created': 'Page created',
  'page-updated': 'Page edited',
  'page-moved': 'Page moved',
  'page-merged': 'Page merged',
  'page-deleted': 'Page deleted',
  'page-restored': 'Page restored',
  'note-added': 'Note added',
  'note-restamped': 'Note restamped',
  'note-removed': 'Note removed',
  'note-restored': 'Note restored',
  'pin-added': 'Pinned',
  'pin-removed': 'Unpinned',
  'sequence-updated': 'Items updated',
};

/** Who wrote something, readably: an importer's run id reads as "Importer". */
function authorName(author: string): string {
  return author.startsWith('importer:') ? 'Importer' : author;
}

/** A small round mark with the author's initial, tinted per author so a page's writers tell apart. */
function AuthorMark({ author }: { author: string }) {
  const name = author.includes(':') ? author.slice(author.indexOf(':') + 1) : author;
  let hash = 0;
  for (const char of author) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  const hues = ['--chart-blue', '--chart-purple', '--chart-green', '--chart-orange', '--chart-pink'];
  const hue = hues[Math.abs(hash) % hues.length];
  return (
    <span
      aria-hidden
      className="flex size-6 shrink-0 items-center justify-center rounded-full border border-border"
      style={{ background: `color-mix(in oklab, var(${hue}) 28%, var(--card))` }}
    >
      <Txt as="span" variant="meta" tone="ink">
        {(name.trim()[0] ?? '?').toUpperCase()}
      </Txt>
    </span>
  );
}

/**
 * The page's address: its home scope, then the keys from that scope down to it
 * (`org:acme#policies/refund`). Null when a page on the way has no key.
 */
function knowledgePagePath(page: KnowledgePagePayload, ancestors: KnowledgePagePayload[]): string | null {
  if (page.isScope) return page.address ?? null;
  const scope = ancestors.find(candidate => candidate.id === page.scopeId);
  if (!scope?.address) return null;
  const below = ancestors.slice(ancestors.indexOf(scope) + 1).filter(candidate => !candidate.isScope);
  const keys = [...below, page].map(candidate => candidate.key);
  if (keys.some(key => !key)) return null;
  return `${scope.address}#${keys.join('/')}`;
}

const BodyLinks = createContext<{
  index: KnowledgePageRefIndex;
  onPageClick: (page: KnowledgePagePayload, itemId?: string) => void;
} | null>(null);

/**
 * A `[[ref]]` from a page body: the page's name as a link when a loaded page answers to the ref, the ref
 * itself in a quiet style when none does. Every other `<span>` the markdown makes passes through.
 */
function BodySpan({ node, ...props }: ComponentProps<'span'> & MarkdownElementProps) {
  const links = useContext(BodyLinks);
  const rawRef = node?.properties[KNOWLEDGE_REF_PROPERTY];
  if (typeof rawRef !== 'string' || !links) return <span {...props} />;
  const rawLabel = node?.properties[KNOWLEDGE_LABEL_PROPERTY];
  const {
    ref,
    label,
    page: target,
    itemId,
  } = resolveKnowledgeBodyLink(links.index, {
    ref: rawRef,
    label: typeof rawLabel === 'string' ? rawLabel : undefined,
  });
  return target ? (
    <KnowledgeTooltip label={ref}>
      <button
        type="button"
        data-testid="knowledge-body-link"
        className="rounded bg-badge-blue-subtle px-1 text-left font-medium wrap-anywhere text-badge-blue-foreground hover:underline"
        onClick={() => links.onPageClick(target, itemId)}
      >
        {label ?? target.name}
      </button>
    </KnowledgeTooltip>
  ) : (
    <KnowledgeTooltip label="No loaded page has this address">
      <span
        data-testid="knowledge-body-link-unresolved"
        className="rounded border border-dashed border-border px-1 wrap-anywhere text-muted-foreground"
      >
        {label ?? ref}
      </span>
    </KnowledgeTooltip>
  );
}

const BODY_REMARK_PLUGINS = [remarkKnowledgeLinks];
const LINE_BREAK_REMARK_PLUGINS = [remarkKnowledgeLinks, remarkKeepLineBreaks];

type LinkedPage = { page: KnowledgePagePayload; count: number };
export type PageLinkLists = { in: LinkedPage[]; out: LinkedPage[] };

function linkedPages(page: KnowledgePagePayload, index: KnowledgePageRefIndex) {
  const counts = new Map<string, { page: KnowledgePagePayload; count: number }>();
  for (const link of page.body ? bodyLinks(page.body) : []) {
    const { page: target } = resolveKnowledgeBodyLink(index, link);
    if (!target || target.id === page.id) continue;
    counts.set(target.id, { page: target, count: (counts.get(target.id)?.count ?? 0) + 1 });
  }
  return [...counts.values()];
}

export function PeekCount({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 px-3 py-2">
      <dt>
        <Txt as="span" variant="caption" tone="muted">
          {label}
        </Txt>
      </dt>
      <dd>
        <Txt as="span" variant="label" tone="ink">
          {value}
        </Txt>
      </dd>
    </div>
  );
}
const BODY_COMPONENTS: MarkdownComponents = { span: BodySpan };

/** Markdown with `[[ref]]` page links, as a page body draws it, for text outside a page body (sequence items). */
export function KnowledgeLinkedMarkdown({
  text,
  index,
  onPageClick,
  keepLineBreaks = false,
}: {
  text: string;
  index: KnowledgePageRefIndex;
  onPageClick: (page: KnowledgePagePayload, itemId?: string) => void;
  /** Show single line breaks as written, as chat-like item text expects. */
  keepLineBreaks?: boolean;
}) {
  const links = useMemo(() => ({ index, onPageClick }), [index, onPageClick]);
  return (
    <BodyLinks.Provider value={links}>
      <MarkdownRenderer
        remarkPlugins={keepLineBreaks ? LINE_BREAK_REMARK_PLUGINS : BODY_REMARK_PLUGINS}
        components={BODY_COMPONENTS}
      >
        {text}
      </MarkdownRenderer>
    </BodyLinks.Provider>
  );
}

export function KnowledgeDetailSection({
  label,
  count,
  className,
  children,
}: {
  label: string;
  count?: number;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section aria-label={label} className={className ? `flex flex-col gap-2 ${className}` : 'flex flex-col gap-2'}>
      <h3 className="flex items-center gap-1.5">
        <Txt as="span" variant="label" tone="ink">
          {label}
        </Txt>
        {count ? (
          <Txt as="span" variant="label" tone="muted" numeric>
            {count}
          </Txt>
        ) : null}
      </h3>
      {children}
    </section>
  );
}

function PageLink({
  page,
  onPageClick,
}: {
  page: KnowledgePagePayload;
  onPageClick: (page: KnowledgePagePayload) => void;
}) {
  return (
    <button
      type="button"
      className="inline text-left font-medium wrap-anywhere text-info-indicator hover:underline"
      onClick={() => onPageClick(page)}
    >
      {page.name}
    </button>
  );
}

type PageMap = ReadonlyMap<string, KnowledgePagePayload>;
const refIndexes = new WeakMap<PageMap, WeakMap<PageMap, KnowledgePageRefIndex>>();

/** One ref index per loaded-pages map (and pages fetched by ref), shared by every note drawn from it. */
function loadedRefIndex(pagesById: PageMap, byRef: PageMap): KnowledgePageRefIndex {
  let forPages = refIndexes.get(pagesById);
  if (!forPages) refIndexes.set(pagesById, (forPages = new WeakMap()));
  let index = forPages.get(byRef);
  if (!index) forPages.set(byRef, (index = knowledgePageRefIndex(pagesById.values(), byRef)));
  return index;
}

/** One note: who wrote it and when, its text with `[[mentions]]` linked when the page is known, and the scopes it is stamped to. */
export function KnowledgeNoteItem({
  note,
  pagesById,
  onPageClick,
  highlighted,
  itemRef,
  showPage,
  compact,
}: {
  note: KnowledgeNotePayload;
  pagesById: ReadonlyMap<string, KnowledgePagePayload>;
  onPageClick: (page: KnowledgePagePayload) => void;
  highlighted?: boolean;
  itemRef?: (element: HTMLLIElement | null) => void;
  /** Name the page the note sits on, for notes listed away from it. */
  showPage?: boolean;
  /** A tighter layout for popups. */
  compact?: boolean;
}) {
  const refIndex = loadedRefIndex(pagesById, useContext(KnowledgePagesByRef));
  // Only a page the server resolved the mention to is linked, however the ref is written.
  const mentionTarget = (ref: string) => noteMentionTarget(refIndex, pagesById, note.mentions, ref);
  const scopeLabel = (id: string) => {
    const scopePage = pagesById.get(id);
    return scopePage?.address ?? scopePage?.name ?? id;
  };
  const onPage = showPage ? pagesById.get(note.pageId) : undefined;
  return (
    <li
      ref={itemRef}
      data-highlighted={highlighted || undefined}
      className={KNOWLEDGE_NOTE[compact ? 'compact' : 'full']}
      style={highlighted ? { borderColor: 'var(--chart-blue)', boxShadow: '0 0 0 1px var(--chart-blue)' } : undefined}
    >
      {compact ? null : <AuthorMark author={note.provenance.author} />}
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <KnowledgeTooltip label={note.provenance.author}>
            <Txt as="span" variant="label" tone="ink" truncate className="max-w-full min-w-0">
              {authorName(note.provenance.author)}
            </Txt>
          </KnowledgeTooltip>
          <Txt as="span" variant="caption" tone="muted" className="min-w-0">
            <RelativeTimestamp value={note.updatedAt} />
            {onPage ? (
              <>
                {' '}
                on <PageLink page={onPage} onPageClick={onPageClick} />
              </>
            ) : null}
          </Txt>
        </div>
        <p className="text-body wrap-anywhere text-foreground">
          {parseRecordSegments(note.text).map((segment, index) => {
            if (segment.type === 'text') return <span key={index}>{segment.value}</span>;
            const target = mentionTarget(segment.value);
            return target ? (
              <KnowledgeTooltip key={index} label={segment.value}>
                <button
                  type="button"
                  data-testid="knowledge-note-link"
                  className="rounded bg-badge-blue-subtle px-1 text-left font-medium wrap-anywhere text-badge-blue-foreground hover:underline"
                  onClick={() => onPageClick(target)}
                >
                  {target.name}
                </button>
              </KnowledgeTooltip>
            ) : (
              <span key={index} className="font-medium wrap-anywhere">
                {segment.value}
              </span>
            );
          })}
        </p>
        {note.stampScopeIds.length > 0 ? (
          <div className="flex min-w-0 flex-wrap gap-1" aria-label="Stamped to">
            {note.stampScopeIds.map(id => (
              <Badge key={id} variant="neutral" size="xs" title={scopeLabel(id)}>
                <span className="truncate">{scopeLabel(id)}</span>
              </Badge>
            ))}
          </div>
        ) : null}
      </div>
    </li>
  );
}

/**
 * The selected page as a page: where it sits, its body as markdown, its child
 * pages, its notes (each with the scopes it is stamped to and who wrote it),
 * the notes elsewhere that mention it, and its recent activity. Bodies are
 * agent-written, so they render through {@link MarkdownRenderer}, which escapes
 * raw HTML and drops unsafe link schemes.
 *
 * Paged lists take a `…More` slot the host fills with the next page's loader.
 */
export function KnowledgePageDetail({
  page,
  notes,
  pin,
  pagesById,
  onPageClick,
  highlightMentionOf,
  ancestors = [],
  mentionedBy = [],
  notesMore,
  childPages,
  sequence,
  sequencePreview,
  activity,
  links,
  onOpenPage,
  compact = false,
}: {
  compact?: boolean;
  onOpenPage?: () => void;
  links?: PageLinkLists;
  page: KnowledgePagePayload;
  notes: KnowledgeNotePayload[];
  pin?: KnowledgePinPayload;
  /** Loaded pages, for scope names and mention links. */
  pagesById: ReadonlyMap<string, KnowledgePagePayload>;
  onPageClick: (page: KnowledgePagePayload, itemId?: string) => void;
  /** Marks the notes that mention this page, e.g. after a mention line in the graph was clicked. */
  highlightMentionOf?: string;
  /** Readable ancestors, root first: a breadcrumb and the page's path. */
  ancestors?: KnowledgePagePayload[];
  /** Notes on other pages that mention this one. */
  mentionedBy?: KnowledgeNotePayload[];
  /** Rendered after the notes: the host's loader for the next page of notes. */
  notesMore?: ReactNode;
  /** The page's children, when the host can list them. */
  childPages?: ReactNode;
  /** A sequence page's items, shown under the body. */
  sequence?: ReactNode;
  /** In the compact panel: a sequence page's first items, shown in place of an empty body. */
  sequencePreview?: ReactNode;
  activity?: KnowledgePageActivityPayload[];
}) {
  const firstHighlighted = useRef<HTMLLIElement | null>(null);
  useEffect(() => {
    firstHighlighted.current?.scrollIntoView?.({ block: 'nearest' });
  }, [highlightMentionOf, notes]);
  let highlightRefSet = false;
  const scope = page.isScope
    ? page
    : (ancestors.find(candidate => candidate.id === page.scopeId) ?? pagesById.get(page.scopeId));
  const path = knowledgePagePath(page, ancestors);

  const kind = pageKindLabel(page);
  // Core's `related` leaves out the page and its ancestors, so notes mentioning them resolve against these too.
  const notePages = useMemo(
    () => new Map([...pagesById, ...[...ancestors, page].map(entry => [entry.id, entry] as const)]),
    [pagesById, ancestors, page],
  );
  const pagesByRef = useContext(KnowledgePagesByRef);
  const refIndex = useMemo(
    () => knowledgePageRefIndex([...pagesById.values(), ...ancestors, page], pagesByRef),
    [pagesById, ancestors, page, pagesByRef],
  );
  const bodyLinks = useMemo(() => ({ index: refIndex, onPageClick }), [refIndex, onPageClick]);
  const bodyRef = useRef<HTMLDivElement>(null);
  const headings = useMemo(() => (page.body ? bodyHeadings(page.body) : []), [page.body]);
  const bodyLinkTargets = useMemo(() => linkedPages(page, refIndex), [page, refIndex]);
  const linksTo = links?.out ?? bodyLinkTargets;
  const linkedFrom = links?.in ?? [];
  const linksIn = links ? links.in.length : mentionedBy.length;

  const body = (
    <BodyLinks.Provider value={bodyLinks}>
      <MarkdownRenderer remarkPlugins={BODY_REMARK_PLUGINS} components={BODY_COMPONENTS}>
        {page.body ?? ''}
      </MarkdownRenderer>
    </BodyLinks.Provider>
  );
  const noBody = (
    <Txt variant="body" tone="muted">
      This {page.isScope ? 'scope' : 'page'} has no body yet.
    </Txt>
  );
  const noteList = (items: KnowledgeNotePayload[]) => (
    <ul className="flex flex-col gap-2">
      {items.map(note => {
        const highlighted = !!highlightMentionOf && note.mentions.includes(highlightMentionOf);
        const takeRef = highlighted && !highlightRefSet;
        if (takeRef) highlightRefSet = true;
        return (
          <KnowledgeNoteItem
            key={note.id}
            note={note}
            pagesById={notePages}
            onPageClick={onPageClick}
            highlighted={highlighted}
            compact={compact}
            itemRef={
              takeRef
                ? element => {
                    firstHighlighted.current = element;
                  }
                : undefined
            }
          />
        );
      })}
    </ul>
  );
  const mentioning = highlightMentionOf ? notes.filter(note => note.mentions.includes(highlightMentionOf)) : [];
  const latest = notes.reduce<KnowledgeNotePayload | undefined>(
    (newest, note) => (!newest || note.updatedAt > newest.updatedAt ? note : newest),
    undefined,
  );
  const peekNotes = mentioning.length > 0 ? mentioning : latest ? [latest] : [];
  const connections =
    linksTo.length > 0 || linkedFrom.length > 0 || mentionedBy.length > 0 ? (
      <KnowledgeDetailSection
        label="Connections"
        count={linksTo.length + Math.max(linkedFrom.length, mentionedBy.length)}
      >
        <div className="flex flex-col gap-4">
          {linksTo.length > 0 ? (
            <section aria-label="Links to" className="flex flex-col gap-1.5">
              <Txt as="h4" variant="caption" tone="muted">
                Links to
              </Txt>
              <ul className="flex flex-col gap-1">
                {linksTo.map(({ page: target, count }) => (
                  <li key={target.id} className="flex min-w-0 items-center gap-2">
                    <IconArrowRight aria-hidden tone="muted" className="size-icon-xs shrink-0" />
                    <button
                      type="button"
                      className="min-w-0 truncate text-left text-body-sm text-foreground hover:underline"
                      onClick={() => onPageClick(target)}
                    >
                      {scopeTitle(target)}
                    </button>
                    {count > 1 ? (
                      <Txt as="span" variant="caption" tone="muted" numeric>
                        ×{count}
                      </Txt>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {linkedFrom.length > 0 ? (
            <section aria-label="Linked from" className="flex flex-col gap-1.5">
              <Txt as="h4" variant="caption" tone="muted">
                Linked from
              </Txt>
              <ul className="flex flex-col gap-1">
                {linkedFrom.map(({ page: source, count }) => (
                  <li key={source.id} className="flex min-w-0 items-center gap-2">
                    <IconArrowLeft aria-hidden tone="muted" className="size-icon-xs shrink-0" />
                    <button
                      type="button"
                      className="min-w-0 truncate text-left text-body-sm text-foreground hover:underline"
                      onClick={() => onPageClick(source)}
                    >
                      {scopeTitle(source)}
                    </button>
                    {count > 1 ? (
                      <Txt as="span" variant="caption" tone="muted" numeric>
                        ×{count}
                      </Txt>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {mentionedBy.length > 0 ? (
            <section aria-label="Mentioned in" className="flex flex-col gap-1.5">
              <Txt as="h4" variant="caption" tone="muted">
                Mentioned in
              </Txt>
              <ul className="flex flex-col gap-2">
                {mentionedBy.map(note => (
                  <KnowledgeNoteItem
                    key={note.id}
                    note={note}
                    pagesById={notePages}
                    onPageClick={onPageClick}
                    showPage
                    compact
                  />
                ))}
              </ul>
            </section>
          ) : null}
        </div>
      </KnowledgeDetailSection>
    ) : null;

  return (
    <article key={page.id} aria-label={page.name} className={KNOWLEDGE_PAGE_ARTICLE}>
      <header className={KNOWLEDGE_PAGE_HEADER[compact ? 'compact' : 'full']}>
        <Breadcrumb label="Breadcrumb" flush>
          {ancestors.map(ancestor => (
            <Crumb key={ancestor.id} as="button" onClick={() => onPageClick(ancestor)}>
              {scopeTitle(ancestor)}
            </Crumb>
          ))}
          <Crumb as="span" isCurrent>
            {scopeTitle(page)}
          </Crumb>
        </Breadcrumb>
        <div className="flex flex-col gap-2">
          {compact ? null : (
            <div className="flex min-w-0 items-center gap-2">
              <KnowledgeSourceIcon page={page} className="size-icon-lg" />
              <KnowledgeTooltip label={(page.isScope ? page.address : path) ?? page.name}>
                <Txt as="h2" variant="title" wrap="anywhere" className="min-w-0" data-testid="knowledge-page-title">
                  {scopeTitle(page)}
                </Txt>
              </KnowledgeTooltip>
              <Badge variant="neutral" size="sm" numeric className="shrink-0">
                v{page.version}
              </Badge>
            </div>
          )}
          {page.description ? (
            <Txt variant="body" tone="muted" wrap="anywhere" lines={compact ? 3 : 6}>
              {page.description}
            </Txt>
          ) : null}
          <div className={KNOWLEDGE_PAGE_BADGES}>
            <Badge variant={page.isScope ? 'info' : 'neutral'} size="sm" data-testid="knowledge-page-kind">
              {kind}
            </Badge>
            {pin ? (
              <Badge variant="warning" size="sm" icon={<IconPin aria-hidden />}>
                {pin.audience.length > 0 ? `Pinned for ${pin.audience.join(', ')}` : 'Pinned'}
              </Badge>
            ) : null}
            {compact ? (
              <Txt as="span" variant="caption" tone="muted" data-testid="knowledge-page-version">
                <Metadata>
                  {page.isScope || !scope ? null : <Metadata.Item>In {scopeTitle(scope)}</Metadata.Item>}
                  <Metadata.Item>v{page.version}</Metadata.Item>
                  <Metadata.Item>
                    Updated{' '}
                    <RelativeTimestamp
                      value={page.updatedAt}
                      label={`Updated by ${authorName(page.updatedBy.author)}`}
                    />
                  </Metadata.Item>
                </Metadata>
              </Txt>
            ) : null}
          </div>
        </div>
      </header>

      {compact ? (
        <div className={KNOWLEDGE_PEEK_BODY}>
          <dl aria-label="Links and notes" className={KNOWLEDGE_PEEK_COUNTS}>
            <PeekCount label="Links in" value={linksIn} />
            <PeekCount label="Links out" value={linksTo.length} />
            <PeekCount label="Notes" value={notesMore ? `${notes.length}+` : notes.length} />
          </dl>
          {sequencePreview ? <KnowledgeDetailSection label="Items">{sequencePreview}</KnowledgeDetailSection> : null}
          {/* The preview takes the panel's free height: a long body scrolls inside it, down to 12rem. */}
          {sequencePreview && !page.body ? null : (
            <KnowledgeDetailSection label="Preview" className={KNOWLEDGE_PEEK_PREVIEW}>
              {page.body ? (
                <ScrollArea className="min-h-0">
                  <div data-testid="knowledge-page-body">{body}</div>
                </ScrollArea>
              ) : (
                noBody
              )}
            </KnowledgeDetailSection>
          )}
          {connections}
          {peekNotes.length > 0 ? (
            <KnowledgeDetailSection label={highlightMentionOf ? 'Notes that mention it' : 'Latest note'}>
              {noteList(peekNotes)}
              {onOpenPage && notes.length > peekNotes.length ? (
                <Button variant="ghost" size="sm" className="self-start" onClick={onOpenPage}>
                  All {notesMore ? '' : `${notes.length} `}notes
                </Button>
              ) : null}
            </KnowledgeDetailSection>
          ) : null}
        </div>
      ) : (
        <div className={KNOWLEDGE_PAGE_BODY}>
          <div className={KNOWLEDGE_PAGE_MAIN}>
            {page.body ? (
              <div ref={bodyRef} data-testid="knowledge-page-body" className="max-w-3xl">
                {body}
              </div>
            ) : sequence ? null : (
              noBody
            )}

            {sequence}

            {notes.length > 0 || notesMore ? (
              <KnowledgeDetailSection label="Notes" count={notesMore ? undefined : notes.length}>
                {noteList(notes)}
                {notesMore}
              </KnowledgeDetailSection>
            ) : null}
          </div>

          <aside className={KNOWLEDGE_PAGE_ASIDE}>
            {headings.length > 1 ? (
              <KnowledgeDetailSection label="On this page">
                <ol className="flex flex-col gap-1.5 border-l border-border">
                  {headings.map((heading, index) => (
                    <li key={index} className={heading.depth > 2 ? 'pl-6' : 'pl-3'}>
                      <button
                        type="button"
                        className="text-left text-body-sm text-muted-foreground hover:text-foreground"
                        onClick={() => {
                          const shown = bodyRef.current?.querySelectorAll('h1, h2, h3');
                          shown?.[index]?.scrollIntoView({ block: 'start', behavior: 'smooth' });
                        }}
                      >
                        <span className="line-clamp-2 wrap-anywhere">{heading.text}</span>
                      </button>
                    </li>
                  ))}
                </ol>
              </KnowledgeDetailSection>
            ) : null}

            <KnowledgeDetailSection label="Details">
              <DataKeysAndValues>
                {page.isScope ? null : (
                  <>
                    <DataKeysAndValues.Key>Scope</DataKeysAndValues.Key>
                    <DataKeysAndValues.Value>{scope ? scopeTitle(scope) : page.scopeId}</DataKeysAndValues.Value>
                  </>
                )}
                <DataKeysAndValues.Key>Updated</DataKeysAndValues.Key>
                <DataKeysAndValues.Value>
                  <RelativeTimestamp value={page.updatedAt} />
                </DataKeysAndValues.Value>
                <DataKeysAndValues.Key>By</DataKeysAndValues.Key>
                <DataKeysAndValues.Value>{authorName(page.updatedBy.author)}</DataKeysAndValues.Value>
                <DataKeysAndValues.Key>Created</DataKeysAndValues.Key>
                <DataKeysAndValues.Value>
                  <RelativeTimestamp value={page.createdAt} />
                </DataKeysAndValues.Value>
                <DataKeysAndValues.Key>Version</DataKeysAndValues.Key>
                <DataKeysAndValues.Value>v{page.version}</DataKeysAndValues.Value>
              </DataKeysAndValues>
            </KnowledgeDetailSection>

            {connections}

            {childPages}

            {activity && activity.length > 0 ? (
              <KnowledgeDetailSection label="Activity">
                <ol className="relative flex flex-col gap-3 border-l border-border pl-4">
                  {activity.map(event => (
                    <li key={event.id} className="relative flex flex-col">
                      <span
                        aria-hidden
                        className="absolute top-1.5 -left-5 size-2 rounded-full border border-border bg-card"
                      />
                      <Txt as="span" variant="body-sm" tone="ink">
                        {ACTIVITY_LABELS[event.action] ?? event.action}
                      </Txt>
                      <Txt as="span" variant="caption" tone="muted" className="min-w-0">
                        <Metadata singleLine>
                          <Metadata.Item className="min-w-0">
                            <KnowledgeTooltip label={event.provenance.author}>
                              <span className="truncate">{authorName(event.provenance.author)}</span>
                            </KnowledgeTooltip>
                          </Metadata.Item>
                          <Metadata.Item className="shrink-0">
                            <RelativeTimestamp value={event.createdAt} />
                          </Metadata.Item>
                        </Metadata>
                      </Txt>
                    </li>
                  ))}
                </ol>
              </KnowledgeDetailSection>
            ) : null}
          </aside>
        </div>
      )}
    </article>
  );
}
