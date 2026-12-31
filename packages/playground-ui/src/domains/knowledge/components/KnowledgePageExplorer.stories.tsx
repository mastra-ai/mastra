import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { expect, userEvent, within } from 'storybook/test';
import type { KnowledgeNotePayload, KnowledgePagePayload } from '../pageTypes';
import type {
  KnowledgeExplorerPageDetail,
  KnowledgeExplorerPageLinks,
  KnowledgeExplorerQueryState,
  KnowledgeExplorerSource,
  KnowledgeExplorerSequenceInfo,
  KnowledgeExplorerSequenceItem,
  KnowledgeExplorerSequenceRequest,
  KnowledgeExplorerSequenceViewProps,
  KnowledgeExplorerView,
} from './KnowledgePageExplorer';
import { KnowledgePageExplorer } from './KnowledgePageExplorer';
import { KnowledgeSequenceItems } from './KnowledgeSequenceItems';
import type { KnowledgeSequenceTypeFilter } from './KnowledgeSequenceItems';

const HOURS_AGO = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const IMPORTER = { author: 'importer:kimp_cbd1e92f-c828-41a8-a118-dc6cbd322a16' };

function page(id: string, parentId: string | null, extra: Partial<KnowledgePagePayload> = {}): KnowledgePagePayload {
  return {
    id,
    scopeId: 'lin',
    parentId,
    isScope: parentId === null,
    position: 'a0',
    name: id,
    version: 1,
    createdBy: IMPORTER,
    updatedBy: IMPORTER,
    createdAt: HOURS_AGO(4),
    updatedAt: HOURS_AGO(4),
    ...extra,
  };
}

const ADDRESS = 'linear:lin_01M6M0HHKH3T8VAWTWZ13MKNCE';
const linear = page('lin', null, {
  name: ADDRESS,
  address: ADDRESS,
  displayLabel: 'Scope',
  description: 'Pages imported from a Linear connection.',
  childCount: 1,
});
const workspace = page('workspace', 'lin', {
  name: 'linear',
  key: 'linear',
  childCount: 2,
  description: 'Everything from the Linear workspace.',
});
const projects = page('projects', 'workspace', { name: 'project', key: 'project', childCount: 2 });
const documents = page('documents', 'workspace', { name: 'document', key: 'document', position: 'a1', childCount: 2 });
const launch = page('launch', 'documents', {
  name: 'Launch plan',
  key: 'launch-plan',
  version: 4,
  description: 'How the Knowledge explorer ships to Studio.',
  body: '## Goals\n\nShip the explorer to every Studio project, then turn on importers for Linear and Notion.\n\nSee [[linear:lin_01M6M0HHKH3T8VAWTWZ13MKNCE#linear/document/roadmap]] for dates.',
  updatedAt: HOURS_AGO(1),
});
const roadmap = page('roadmap', 'documents', { name: 'Roadmap', key: 'roadmap', position: 'a1' });
const studio = page('studio', 'projects', {
  name: 'Studio in Platform',
  key: 'studio',
  body: [
    '## Why',
    'Teams want one place to build, deploy and watch their agents, so Studio moves into Platform.',
    'Dates follow the [[linear:lin_01M6M0HHKH3T8VAWTWZ13MKNCE#linear/document/launch-plan]].',
    '## Milestones',
    ...Array.from(
      { length: 12 },
      (_, step) =>
        `${step + 1}. Milestone ${step + 1}: ship the next slice of Studio inside Platform and check it with a design partner.`,
    ),
    '## Open questions',
    '- Which Studio routes stay local-only?',
    '- How do project tokens reach the playground?',
    '- What does a Knowledge-only project show first?',
  ].join('\n\n'),
});
const gateway = page('gateway', 'projects', {
  name: 'Gateway BYOK connections and project routing for every environment',
  key: 'gateway',
  position: 'a1',
});
const general = page('general', 'workspace', {
  name: '#general',
  key: 'general',
  position: 'a2',
  description: 'Messages from the #general Slack channel.',
});
const runbook = page('runbook', 'documents', { name: 'Refund runbook', key: 'refund-runbook' });
const approve = page('approve', 'runbook', { name: 'Approve the refund', key: 'approve' });
const pages = [linear, workspace, projects, documents, launch, roadmap, studio, gateway, general, runbook, approve];

const SLACK = 'importer:slack';
function item(
  externalId: string,
  hoursAgo: number,
  name: string,
  body: string,
  extra: Partial<KnowledgeExplorerSequenceItem> = {},
): KnowledgeExplorerSequenceItem {
  return {
    id: `e-${externalId}`,
    sequenceId: 'general',
    externalId,
    occurredAt: HOURS_AGO(hoursAgo),
    position: null,
    writtenAt: HOURS_AGO(hoursAgo),
    editedAt: null,
    deletedAt: null,
    type: null,
    title: null,
    body,
    links: [],
    properties: { author: name },
    pageId: null,
    version: 1,
    writtenBy: SLACK,
    ...extra,
  };
}

const ITEMS = [
  item('1700000400.000100', 1, 'Ana', 'Release notes for 1.84 are drafted; please read them before 3pm.'),
  item('1700000300.000200', 2, 'Ben', 'Looks good. One fix: the memory section should mention the new TTL.', {
    type: 'thread-reply',
    editedAt: HOURS_AGO(1.5),
    version: 2,
  }),
  item('deploy-184', 2.5, 'CI', '', {
    type: 'deploy',
    title: 'Deployed 1.84 to production',
    body: null,
    links: [{ url: 'https://github.com/mastra-ai/mastra/actions', title: 'Release workflow' }],
    properties: { env: 'production', durationSeconds: 412, commit: 'b056717e' },
    writtenBy: 'importer:ci',
  }),
  item('1700000200.000300', 3, 'Cleo', '', {
    body: null,
    deletedAt: HOURS_AGO(2.5),
    type: 'thread-reply',
  }),
  item('1700000100.000100', 5, 'Ana', 'Thread for 1.84 release notes review.'),
  item('1699990000.000100', 30, 'Dev', 'CI is green again after the lease TTL flake fix.'),
];

const SEQUENCE: KnowledgeExplorerSequenceInfo = {
  orderBy: 'timeline',
  itemSchema: {
    name: 'release-events',
    schemaMissing: false,
    resolved: {
      description: 'Deploys and release chatter',
      types: {
        deploy: {
          label: 'Deploy',
          propertiesSchema: {
            type: 'object',
            properties: { env: { type: 'string' }, durationSeconds: { type: 'number' } },
          },
        },
      },
    },
  },
};

const RUNBOOK: KnowledgeExplorerSequenceInfo = {
  orderBy: 'position',
  itemSchema: {
    name: 'runbook-steps',
    schemaMissing: false,
    resolved: {
      types: {
        step: { label: 'Step', propertiesSchema: { type: 'object', properties: { owner: { type: 'string' } } } },
      },
    },
  },
};

const STEPS: KnowledgeExplorerSequenceItem[] = [
  item('check', 0, 'Cleo', '', {
    occurredAt: null,
    position: 'a0',
    type: 'step',
    title: 'Check the order and the payment',
    body: 'Find the order in the admin and confirm the payment cleared.',
    properties: { owner: 'Support', slaMinutes: 30 },
  }),
  item('page:approve', 0, 'Cleo', '', {
    occurredAt: null,
    position: 'a1',
    title: 'Approve the refund',
    body: null,
    pageId: 'approve',
  }),
  item('notify', 0, 'Cleo', '', {
    occurredAt: null,
    position: 'a2',
    type: 'step',
    title: 'Tell the customer',
    body: null,
    links: [{ url: 'https://example.com/templates/refund', title: 'Refund email template' }],
    properties: { owner: 'Support' },
  }),
];

function runbookFor(request: KnowledgeExplorerSequenceRequest) {
  let items = STEPS.filter(
    item =>
      (!request.types || (item.type !== null && request.types.includes(item.type))) && (!request.untyped || !item.type),
  );
  if (request.order === 'desc') items = [...items].reverse();
  return { items, nextCursor: null };
}

function sequenceFor(request: KnowledgeExplorerSequenceRequest) {
  let items = ITEMS.filter(
    item =>
      (!request.since || (item.occurredAt ?? '') >= request.since) &&
      (!request.until || (item.occurredAt ?? '') < request.until) &&
      (!request.types ||
        (item.type !== null && request.types.includes(item.type)) ||
        (request.untyped && !item.type)) &&
      (!request.untyped || request.types || !item.type) &&
      (!request.q || `${item.title ?? ''} ${item.body ?? ''}`.toLowerCase().includes(request.q.toLowerCase())),
  );
  if (request.order === 'asc') items = [...items].reverse();
  if (request.q) return { items, nextCursor: null };
  const start = request.cursor ? Number(request.cursor) : 0;
  const page = items.slice(start, start + 4);
  return { items: page, nextCursor: start + 4 < items.length ? String(start + 4) : null };
}

const notes: KnowledgeNotePayload[] = [
  {
    id: 'n1',
    pageId: 'launch',
    text: 'Moved the importer run log out of the table and into the expanded row. See [[Roadmap]].',
    stampScopeIds: [],
    mentions: ['roadmap'],
    provenance: { author: 'planner' },
    createdAt: HOURS_AGO(2),
    updatedAt: HOURS_AGO(2),
  },
];

// A note a user wrote through an MCP client: its author id is one long unbreakable token.
const USER_MENTION: KnowledgeNotePayload = {
  id: 'n-user',
  pageId: 'launch',
  text: 'Deploys freeze during the launch week, see [[Roadmap]].',
  stampScopeIds: [],
  mentions: ['roadmap'],
  provenance: { author: 'user:user_01KQWPBYGGDW0C5GX22G1E5REP via mcp:Mozilla' },
  createdAt: HOURS_AGO(21),
  updatedAt: HOURS_AGO(21),
};

/** A story host: holds the filters and cursors a real host keeps, and feeds the parts canned pages. */
function StorySequence({ pageId, info, onOpenPage }: KnowledgeExplorerSequenceViewProps) {
  const [query, setQuery] = useState('');
  const [reversed, setReversed] = useState(false);
  const [typeFilter, setTypeFilter] = useState<KnowledgeSequenceTypeFilter>({ kind: 'all' });
  const [pages, setPages] = useState(1);
  const position = info.orderBy === 'position';
  const filters: KnowledgeExplorerSequenceRequest = {};
  if (reversed) filters.order = position ? 'desc' : 'asc';
  if (typeFilter.kind === 'type') filters.types = [typeFilter.type];
  if (typeFilter.kind === 'untyped') filters.untyped = true;
  if (query) filters.q = query;
  const read = (cursor?: string) => (pageId === 'runbook' ? runbookFor : sequenceFor)({ ...filters, cursor });
  const loaded = [read()];
  while (loaded.length < pages && loaded.at(-1)?.nextCursor) loaded.push(read(loaded.at(-1)?.nextCursor ?? undefined));
  const refilter =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      setPages(1);
      set(value);
    };
  return (
    <KnowledgeSequenceItems.Root>
      <KnowledgeSequenceItems.Schema info={info} />
      <KnowledgeSequenceItems.Filters
        info={info}
        from=""
        to=""
        reversed={reversed}
        typeFilter={typeFilter}
        query={query}
        onQueryChange={refilter(setQuery)}
        onFromChange={() => {}}
        onToChange={() => {}}
        onReverse={() => refilter(setReversed)(!reversed)}
        onTypeChange={refilter(setTypeFilter)}
      />
      <KnowledgeSequenceItems.List
        items={loaded.flatMap(page => page.items)}
        info={info}
        onOpenPage={onOpenPage}
        query={query}
      />
      <KnowledgeSequenceItems.Pagination
        error={null}
        onRetry={() => {}}
        hasMore={Boolean(loaded.at(-1)?.nextCursor)}
        onLoadMore={() => setPages(count => count + 1)}
        loadLabel={position ? 'Load more items' : 'Load older items'}
      />
    </KnowledgeSequenceItems.Root>
  );
}

const ok = <T,>(data: T): KnowledgeExplorerQueryState<T> => ({ data, isPending: false, isError: false, error: null });
const pending: KnowledgeExplorerQueryState<never> = { isPending: true, isError: false, error: null };
const failed: KnowledgeExplorerQueryState<never> = {
  isPending: false,
  isError: true,
  error: new Error('The knowledge service did not answer.'),
};

function detail(target: KnowledgePagePayload): KnowledgeExplorerPageDetail {
  const ancestors: KnowledgePagePayload[] = [];
  for (let at = target.parentId; at;) {
    const parent = pages.find(candidate => candidate.id === at);
    if (!parent) break;
    ancestors.unshift(parent);
    at = parent.parentId;
  }
  return {
    page: target,
    notes: target.id === 'launch' ? notes : [],
    mentionedBy: target.id === 'roadmap' ? [USER_MENTION] : undefined,
    ancestors,
    related: pages,
    sequence: target.id === 'general' ? SEQUENCE : target.id === 'runbook' ? RUNBOOK : undefined,
  };
}

const SEARCH_HITS = [
  'Is there anything on the mobile piece for client SDKs?',
  'Query traces and spans reference: aggregate spans with the client SDK and group them by model, tool and agent',
  'Launch plan',
  'Roadmap',
];

function source(state: 'ready' | 'loading' | 'error'): KnowledgeExplorerSource {
  return {
    usePage: pageId => {
      if (state === 'loading') return pending;
      if (state === 'error') return failed;
      const target = pages.find(candidate => candidate.id === pageId);
      return target ? ok(detail(target)) : failed;
    },
    useSearch: query => ({
      data: {
        results: query
          ? SEARCH_HITS.map((name, index) => ({
              page: pages.find(candidate => candidate.name === name) ?? page(`hit${index}`, 'lin', { name }),
            }))
          : [],
      },
    }),
    useTreeLevels: requests =>
      requests.map(request =>
        state === 'loading'
          ? pending
          : ok({ pages: pages.filter(candidate => candidate.parentId === (request.parentId || null)) }),
      ),
    useActivity: pageId =>
      ok({
        events: [
          {
            id: `updated-${pageId}`,
            action: 'page-updated',
            scopeId: 'lin',
            pageId,
            provenance: IMPORTER,
            createdAt: HOURS_AGO(1),
          },
          {
            id: `created-${pageId}`,
            action: pageId === 'lin' ? 'scope-created' : 'page-created',
            scopeId: 'lin',
            pageId,
            provenance: IMPORTER,
            createdAt: HOURS_AGO(4),
          },
        ],
      }),
    usePageLinks: pageId => {
      const edges = LINK_EDGES.filter(edge => edge.fromPageId === pageId || edge.toPageId === pageId);
      const ends = new Set(edges.flatMap(edge => [edge.fromPageId, edge.toPageId]));
      return ok({ edges, pages: pages.filter(candidate => ends.has(candidate.id)), truncated: false });
    },
    renderSequence: props => <StorySequence {...props} />,
  };
}

// Launch plan links out to Roadmap, and Studio in Platform and Gateway link into it, so its drawer draws both
// link colours. Roadmap is pinned.
const LINK_EDGES: KnowledgeExplorerPageLinks['edges'] = [
  { fromPageId: 'launch', toPageId: 'roadmap', kind: 'body', count: 1 },
  { fromPageId: 'studio', toPageId: 'launch', kind: 'body', count: 1 },
  { fromPageId: 'gateway', toPageId: 'launch', kind: 'body', count: 2 },
];

const graph = {
  pages,
  edges: [{ kind: 'link' as const, source: 'launch', target: 'roadmap' }],
  pinnedIds: ['roadmap'],
  truncated: false,
};

function Explorer({
  view: initialView,
  pageId,
  state = 'ready',
}: {
  view: KnowledgeExplorerView;
  pageId?: string;
  state?: 'ready' | 'loading' | 'error';
}) {
  const [selected, setSelected] = useState<string | null>(pageId ?? null);
  const [view, setView] = useState<KnowledgeExplorerView>(initialView);
  return (
    <div className="flex h-screen flex-col p-4">
      <KnowledgePageExplorer
        graph={graph}
        source={source(state)}
        selectedPageId={selected}
        onSelect={setSelected}
        view={view}
        onViewChange={setView}
      />
    </div>
  );
}

const meta: Meta<typeof Explorer> = {
  title: 'Domains/Knowledge/PageExplorer',
  component: Explorer,
  parameters: { layout: 'fullscreen' },
};

export default meta;
type Story = StoryObj<typeof Explorer>;

export const Graph: Story = { args: { view: 'graph' } };

export const GraphWithDrawer: Story = { args: { view: 'graph', pageId: 'launch' } };

export const GraphWithLongPageDrawer: Story = { args: { view: 'graph', pageId: 'studio' } };

export const ImportedScope: Story = { args: { view: 'page', pageId: 'lin' } };

export const Page: Story = { args: { view: 'page', pageId: 'launch' } };

export const LongPageName: Story = { args: { view: 'page', pageId: 'gateway' } };

export const Loading: Story = { args: { view: 'page', pageId: 'launch', state: 'loading' } };

export const PageError: Story = { args: { view: 'page', pageId: 'launch', state: 'error' } };

export const Sequence: Story = { args: { view: 'page', pageId: 'general' } };

export const PositionSequence: Story = { args: { view: 'page', pageId: 'runbook' } };

export const MentionedByUser: Story = { args: { view: 'page', pageId: 'roadmap' } };

/**
 * A page open over the canvas with search results listed on top of it. The pointer lands on whatever is painted
 * where the result overlaps the page, so the result only opens if the dropdown is drawn above the page.
 */
export const SearchOverOpenPage: Story = {
  args: { view: 'page', pageId: 'launch' },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByPlaceholderText(/Search pages/), 'road');
    const option = await canvas.findByRole('option', { name: /Roadmap/ });
    const panel = canvas.getByRole('region', { name: 'Selected page' });
    const result = option.getBoundingClientRect();
    const opened = panel.getBoundingClientRect();
    // The check only means something where the result and the open page overlap.
    await expect(result.right).toBeGreaterThan(opened.left + 16);
    const painted = canvasElement.ownerDocument.elementFromPoint(result.right - 8, result.top + result.height / 2);
    await expect(option.contains(painted)).toBe(true);
    await userEvent.click(painted as Element);
    await expect(await canvas.findByRole('heading', { name: 'Roadmap' })).toBeVisible();
  },
};
