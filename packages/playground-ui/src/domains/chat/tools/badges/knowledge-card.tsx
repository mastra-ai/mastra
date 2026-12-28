import type { ReactNode } from 'react';
import { isRecord } from '../../messages/signal-data';
import { readExtent, writeExtent } from './knowledge-body-range';
import type { ListEntry, PageSummary } from './knowledge-card-data';
import { asListEntry, asNotes, asPage, resultRefIds, str, withExtent } from './knowledge-card-data';
import { Body, ListTree, Meta, NoteList, NoteText, PageLine, PageLink, ReadLines } from './knowledge-card-parts';
import { ToolCallOutput } from '@/ds/components/ai/tool-call';
import { Txt } from '@/ds/components/Txt';

export interface KnowledgeCard {
  title: string;
  detail?: string;
  body: ReactNode;
}

const FAILED_TITLES: Record<string, string> = {
  knowledge_search: "Couldn't search Knowledge",
  knowledge_read: "Couldn't read",
  knowledge_page: "Couldn't change page",
  knowledge_note: "Couldn't change note",
  knowledge_pin: "Couldn't change pin",
};

/**
 * What each Knowledge tool's settled result says, or null when the shape isn't one we know.
 * A failed call (`errorText` set) gets a card naming what it tried and the error it got.
 */
export function knowledgeCard(
  toolName: string,
  input: unknown,
  output: unknown,
  errorText?: string,
): KnowledgeCard | null {
  const args = isRecord(input) ? input : {};
  const failedTitle = FAILED_TITLES[toolName];
  if (errorText !== undefined && failedTitle) {
    return {
      title: failedTitle,
      detail: str(args.page) ?? str(args.query),
      body: <ToolCallOutput text={errorText || 'The tool call failed.'} error data-testid="knowledge-tool-error" />,
    };
  }
  if (!isRecord(output)) return null;
  switch (toolName) {
    case 'knowledge_search': {
      if (!Array.isArray(output.results)) return null;
      const hits = output.results.filter(isRecord);
      return {
        title: 'Searched Knowledge',
        detail: str(args.query),
        body: hits.length ? (
          <ul className="flex flex-col gap-1.5">
            {hits.map((hit, index) => {
              const page = asPage(hit.page);
              const [note] = asNotes([hit.note]);
              return page ? (
                <li key={`${page.id}-${note?.id ?? index}`} className="flex flex-col">
                  <PageLine page={page} />
                  {note ? (
                    <Meta>
                      <NoteText note={note} />
                    </Meta>
                  ) : null}
                </li>
              ) : null;
            })}
          </ul>
        ) : (
          <Meta>No matches</Meta>
        ),
      };
    }
    case 'knowledge_read': {
      const page = asPage(output.page);
      if (!page) {
        if (!Array.isArray(output.scopes)) return null;
        const scopes = output.scopes.filter(isRecord);
        return {
          title: 'Listed Knowledge scopes',
          body: (
            <ul className="flex flex-col gap-1">
              {scopes.map(scope => (
                <li key={String(scope.address)}>
                  <Txt as="span" variant="body-sm">
                    {String(scope.name)}
                  </Txt>{' '}
                  <Meta>{String(scope.address)}</Meta>
                </li>
              ))}
            </ul>
          ),
        };
      }
      const extent = readExtent(output, args);
      const notes = asNotes(output.notes);
      const children = Array.isArray(output.children)
        ? output.children.map(asPage).filter((child): child is PageSummary => child !== undefined)
        : [];
      const mentionedIn = asNotes(output.mentionedIn);
      const childScopes = Array.isArray(output.childScopes) ? output.childScopes.filter(isRecord) : [];
      return {
        title: 'Read',
        detail: withExtent(page.name, extent),
        body: (
          <div className="flex flex-col gap-2">
            <PageLine page={page} />
            {extent ? <Meta>{extent.summary}</Meta> : null}
            {page.description ? <Meta>{page.description}</Meta> : null}
            {page.body ? <Body markdown={page.body} refIds={resultRefIds(page, [...notes, ...mentionedIn])} /> : null}
            <ReadLines page={output.page} />
            {notes.length ? <NoteList notes={notes} /> : null}
            {children.length ? <Meta>Child pages: {children.map(child => child.name).join(', ')}</Meta> : null}
            {childScopes.length ? (
              <Meta>
                Child scopes:{' '}
                {childScopes
                  .map(scope =>
                    scope.address ? `${String(scope.name)} (${String(scope.address)})` : String(scope.name),
                  )
                  .join(', ')}
              </Meta>
            ) : null}
            {mentionedIn.length ? (
              <div className="flex flex-col gap-1">
                <Meta>Mentioned in</Meta>
                <NoteList notes={mentionedIn} />
              </div>
            ) : null}
          </div>
        ),
      };
    }
    case 'knowledge_page': {
      const page = asPage(output.page);
      if (!page) return null;
      const op = str(args.op);
      if (op === 'delete') {
        // The page no longer exists, so name it without a link.
        return { title: 'Deleted page', detail: page.name, body: <PageLine page={page} linked={false} /> };
      }
      const title =
        op === 'move' ? 'Moved page' : op === 'merge' ? 'Merged page' : args.page ? 'Updated page' : 'Created page';
      const body = str(args.body);
      const description = str(args.description);
      const extent = writeExtent(args);
      return {
        title,
        detail: withExtent(page.name, extent),
        body: (
          <div className="flex flex-col gap-2">
            <PageLine page={page} />
            {extent ? <Meta>{extent.summary}</Meta> : null}
            {op === 'merge' && str(args.page) ? <Meta>Merged {str(args.page)} into this page</Meta> : null}
            {typeof page.version === 'number' ? <Meta>Version {page.version}</Meta> : null}
            {description ? <Meta>{description}</Meta> : null}
            {body ? <Body markdown={body} refIds={resultRefIds(page, [])} /> : null}
          </div>
        ),
      };
    }
    case 'knowledge_note': {
      if (str(output.removed)) return { title: 'Removed note', body: <Meta>Note {String(output.removed)}</Meta> };
      const [note] = asNotes([output.note]);
      if (!note) return null;
      const pageRef = str(args.page);
      const pageId = str(output.page);
      return {
        title: str(args.op) === 'restamp' ? 'Restamped note' : 'Added note',
        detail: pageRef,
        body: (
          <div className="flex flex-col gap-1">
            <Txt as="span" variant="body-sm">
              <NoteText note={note} />
            </Txt>
            {pageId ? (
              <Meta>
                On <PageLink page={{ id: pageId, name: pageRef ?? 'the page' }} />
              </Meta>
            ) : null}
          </div>
        ),
      };
    }
    case 'knowledge_pin': {
      const pageId = str(output.page);
      if (!pageId || !Array.isArray(output.audience)) return null;
      const pageRef = str(args.page);
      const audience = output.audience.filter((entry): entry is string => typeof entry === 'string');
      return {
        title: str(args.op) === 'unpin' ? 'Unpinned page' : 'Pinned page',
        detail: pageRef,
        body: (
          <div className="flex flex-col gap-1">
            <Meta>
              <PageLink page={{ id: pageId, name: pageRef ?? 'the page' }} />
            </Meta>
            <Meta>{audience.length ? `Pinned for ${audience.join(', ')}` : 'No longer pinned for anyone'}</Meta>
          </div>
        ),
      };
    }
    case 'knowledge_list': {
      if (!Array.isArray(output.entries)) return null;
      const entries = output.entries.map(asListEntry).filter((entry): entry is ListEntry => entry !== undefined);
      const from = str(args.from);
      const more = str(output.nextCursor) || output.more !== undefined;
      return {
        title: from ? 'Listed pages' : 'Listed Knowledge scopes',
        detail: from,
        body: (
          <div className="flex flex-col gap-2">
            {entries.length ? <ListTree entries={entries} /> : <Meta>{from ? 'No pages under it' : 'No scopes'}</Meta>}
            {more ? <Meta>More entries not shown</Meta> : null}
          </div>
        ),
      };
    }
    default:
      return null;
  }
}
