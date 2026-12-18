import type { Meta, StoryObj } from '@storybook/react-vite';
import { useRef, useState } from 'react';
import { DataList } from './data-list';
import type { DataListSort } from './data-list';
import { DataListSkeleton } from './data-list-skeleton';
import { Badge } from '@/ds/components/Badge';
import { Button } from '@/ds/components/Button';
import { Status } from '@/ds/components/StatusIndicators';
import { IconPencil } from '@/ds/icons/central/IconPencil';
import { TrashIcon } from '@/ds/icons/TrashIcon';
import { useTableKeydown } from '@/lib/keyboard';

const meta: Meta<typeof DataList> = {
  title: 'Design System/DataDisplay/DataList',
  parameters: {
    layout: 'padded',
  },
};

export default meta;
type Story = StoryObj<typeof DataList>;

const SAMPLE_RUNS = [
  {
    id: 'run_8f3a91b2c4d6e8f0',
    input: 'What is the weather in Tokyo?',
    status: 'success',
    createdAt: '2026-05-21T09:14:22.123Z',
  },
  {
    id: 'run_2e7c89d1a3b5f7e9',
    input: 'Summarize the latest sales report',
    status: 'success',
    createdAt: '2026-05-21T08:42:11.456Z',
  },
  {
    id: 'run_5a1b4c7d9e2f3a6b',
    input: 'Translate hello to Japanese',
    status: 'failed',
    createdAt: '2026-05-20T17:03:55.789Z',
  },
  {
    id: 'run_9d4e7f2a5c8b1d3e',
    input: 'Generate a recipe for banana bread',
    status: 'success',
    createdAt: '2026-05-20T11:21:08.012Z',
  },
];

type SampleRun = (typeof SAMPLE_RUNS)[number];

const COLUMNS = 'auto minmax(0,1fr) auto auto auto';

function RunsHeader() {
  return (
    <DataList.Top>
      <DataList.TopCell>ID</DataList.TopCell>
      <DataList.TopCell>Input</DataList.TopCell>
      <DataList.TopCell>Status</DataList.TopCell>
      <DataList.TopCell>Date</DataList.TopCell>
      <DataList.TopCell>Time</DataList.TopCell>
    </DataList.Top>
  );
}

function RunCells({ run }: { run: SampleRun }) {
  const failed = run.status === 'failed';
  const statusLabel = failed ? 'Failed' : 'Success';

  return (
    <>
      <DataList.IdCell id={run.id} />
      <DataList.TextCell>{run.input}</DataList.TextCell>
      <DataList.Cell>
        <Status
          presentation={
            failed
              ? { label: statusLabel, tone: 'error', description: 'The run failed.' }
              : { label: statusLabel, tone: 'success', description: 'The run completed successfully.' }
          }
        />
      </DataList.Cell>
      <DataList.DateCell timestamp={run.createdAt} />
      <DataList.TimeCell timestamp={run.createdAt} />
    </>
  );
}

/** Canonical DataList appearance and density. */
export const Default: Story = {
  render: () => (
    <DataList columns={COLUMNS}>
      <RunsHeader />
      {SAMPLE_RUNS.map(run => (
        <DataList.RowButton key={run.id} onClick={() => {}}>
          <RunCells run={run} />
        </DataList.RowButton>
      ))}
    </DataList>
  ),
};

/**
 * `reorderable` lets users drag header cells (or press Alt+Arrow on a focused header) to move columns.
 * The order persists in localStorage under the list `id`, which is required. Sticky columns stay pinned.
 */
export const Reorderable: Story = {
  render: () => (
    <div className="max-w-190">
      <DataList
        columns="minmax(12rem,auto) auto auto auto auto auto"
        mask={{ left: false }}
        reorderable
        id="storybook-usage"
      >
        <DataList.Top>
          <DataList.TopCell sticky="start">Resource</DataList.TopCell>
          <DataList.TopCell align="end">Input</DataList.TopCell>
          <DataList.TopCell align="end">Output</DataList.TopCell>
          <DataList.TopCell align="end">Latency</DataList.TopCell>
          <DataList.TopCell align="end">Runs</DataList.TopCell>
          <DataList.TopCell align="end">Cost</DataList.TopCell>
        </DataList.Top>
        {Array.from({ length: 5 }, (_, index) => (
          <DataList.RowButton key={index} onClick={() => {}}>
            <DataList.RowHeaderCell>Resource {index + 1}</DataList.RowHeaderCell>
            <DataList.NumberCell>{(index * 1300 + 6200).toLocaleString()}</DataList.NumberCell>
            <DataList.NumberCell>{(index * 840 + 2100).toLocaleString()}</DataList.NumberCell>
            <DataList.NumberCell>{180 + index * 24}ms</DataList.NumberCell>
            <DataList.NumberCell>{(index + 1) * 17}</DataList.NumberCell>
            <DataList.NumberCell highlight>${(index * 0.014 + 0.008).toFixed(3)}</DataList.NumberCell>
          </DataList.RowButton>
        ))}
      </DataList>
    </div>
  ),
};

const SAMPLE_EVALS = [
  { name: 'tone-check', model: 'openai/gpt-6-luna', published: true, runs: 1240, failed: 0, cost: 0.412 },
  {
    name: 'faithfulness',
    model: 'anthropic/claude-sonnet-5-5',
    published: false,
    runs: 86,
    failed: 3,
    cost: 1.07,
    error: 'Rate limited',
  },
  { name: 'toxicity', model: 'google/gemini-3.8-flash', published: true, runs: 9, failed: 0, cost: 0.016 },
];

/**
 * A column aligns as one: its `TopCell` and its body cells take the same `align`. `center` suits a short mark,
 * `end` figures read by magnitude (`NumberCell` ends by default). Cells set their ink with `tone`, line digits up
 * with `numeric` and set identifiers in `font="mono"`. `empty="blank"` leaves an optional slot empty instead of
 * marking a missing value with a dash.
 */
export const CellAlignmentAndInk: Story = {
  render: () => (
    <DataList columns="minmax(8rem,auto) auto auto auto auto auto minmax(8rem,1fr)">
      <DataList.Top>
        <DataList.TopCell>Scorer</DataList.TopCell>
        <DataList.TopCell>Model</DataList.TopCell>
        <DataList.TopCell align="center">Published</DataList.TopCell>
        <DataList.TopCell align="center">Failed</DataList.TopCell>
        <DataList.TopCellWithTooltip align="end" tooltip="Runs in the last 30 days">
          Runs
        </DataList.TopCellWithTooltip>
        <DataList.TopCell align="end">Cost</DataList.TopCell>
        <DataList.TopCell>Last error</DataList.TopCell>
      </DataList.Top>
      {SAMPLE_EVALS.map(row => (
        <DataList.RowButton key={row.name} onClick={() => {}}>
          <DataList.NameCell>{row.name}</DataList.NameCell>
          <DataList.TextCell font="mono">{row.model}</DataList.TextCell>
          <DataList.Cell align="center" empty="blank">
            {row.published ? (
              <Badge size="xs" variant="success">
                Live
              </Badge>
            ) : null}
          </DataList.Cell>
          <DataList.Cell align="center" numeric tone={row.failed > 0 ? 'destructive' : undefined}>
            {row.failed}
          </DataList.Cell>
          <DataList.NumberCell>{row.runs.toLocaleString()}</DataList.NumberCell>
          <DataList.NumberCell highlight>${row.cost.toFixed(3)}</DataList.NumberCell>
          <DataList.TextCell tone="destructive">{row.error}</DataList.TextCell>
        </DataList.RowButton>
      ))}
    </DataList>
  ),
};

/** `light` drops the panel behind the rows so the list sits directly on the page. */
export const Light: Story = {
  render: () => (
    <DataList columns={COLUMNS} variant="light">
      <RunsHeader />
      {SAMPLE_RUNS.map(run => (
        <DataList.RowButton key={run.id} onClick={() => {}}>
          <RunCells run={run} />
        </DataList.RowButton>
      ))}
    </DataList>
  ),
};

/**
 * `RowWrapper tracks="own"`: each row lays its cells on its own tracks, set with `[--data-list-row-columns:…]`,
 * so the wide badge in one row doesn't narrow the others' inputs. Each row is a rounded tile of its own. Also
 * shows `highlighted` (the row a deep link opened) and `pending` (a change in flight).
 */
export const OwnTracks: Story = {
  render: () => (
    <DataList columns="minmax(0,1fr)" variant="light">
      {SAMPLE_RUNS.map((run, index) => (
        <DataList.RowWrapper
          key={run.id}
          tracks="own"
          highlighted={index === 1}
          pending={index === 3}
          onSelectRow={() => {}}
          className="[--data-list-row-columns:auto_minmax(0,1fr)_auto]"
        >
          <DataList.Cell>
            <Badge>{index === 0 ? 'Needs a second review' : 'Run'}</Badge>
          </DataList.Cell>
          <DataList.TextCell>{run.input}</DataList.TextCell>
          <DataList.TimeCell timestamp={run.createdAt} />
        </DataList.RowWrapper>
      ))}
    </DataList>
  ),
};

/** Semantic error and featured row states. */
export const RowStates: Story = {
  render: () => (
    <DataList columns={COLUMNS}>
      <RunsHeader />
      {SAMPLE_RUNS.map((run, index) => (
        <DataList.RowButton
          key={run.id}
          onClick={() => {}}
          variant={run.status === 'failed' ? 'error' : 'default'}
          featured={index === 1}
        >
          <RunCells run={run} />
        </DataList.RowButton>
      ))}
    </DataList>
  ),
};

/** Multi-select with checkboxes that remain visible without hover. */
export const WithSelection: Story = {
  render: function WithSelectionStory() {
    const [selected, setSelected] = useState<Set<string>>(new Set());
    const allIds = SAMPLE_RUNS.map(run => run.id);
    const allSelected = selected.size === allIds.length;
    const someSelected = selected.size > 0 && !allSelected;

    const toggle = (id: string) => {
      setSelected(previous => {
        const next = new Set(previous);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    };

    return (
      <DataList columns={`auto ${COLUMNS}`}>
        <DataList.Top hasLeadingCell>
          <DataList.TopSelectCell
            checked={someSelected ? 'indeterminate' : allSelected}
            onToggle={() => setSelected(allSelected ? new Set() : new Set(allIds))}
            aria-label="Select all"
          />
          <DataList.TopCells colStart={2}>
            <DataList.TopCell>ID</DataList.TopCell>
            <DataList.TopCell>Input</DataList.TopCell>
            <DataList.TopCell>Status</DataList.TopCell>
            <DataList.TopCell>Date</DataList.TopCell>
            <DataList.TopCell>Time</DataList.TopCell>
          </DataList.TopCells>
        </DataList.Top>
        {SAMPLE_RUNS.map(run => (
          <DataList.RowWrapper key={run.id}>
            <DataList.SelectCell
              checked={selected.has(run.id)}
              onToggle={() => toggle(run.id)}
              aria-label={`Select ${run.id}`}
            />
            <DataList.RowButton colStart={2} onClick={() => toggle(run.id)}>
              <RunCells run={run} />
            </DataList.RowButton>
          </DataList.RowWrapper>
        ))}
      </DataList>
    );
  },
};

/** Trailing actions stay hidden until their row is hovered or focused. */
export const WithActions: Story = {
  render: () => (
    <DataList columns="minmax(8rem,auto) minmax(8rem,1fr) minmax(0,2fr) auto">
      <DataList.Top>
        <DataList.TopCell>Name</DataList.TopCell>
        <DataList.TopCell>Path</DataList.TopCell>
        <DataList.TopCell>Description</DataList.TopCell>
        <DataList.TopCell> </DataList.TopCell>
      </DataList.Top>
      {[
        { name: 'web-search', path: '/skills/web-search', description: 'Search the web and return summaries.' },
        { name: 'file-system', path: '/skills/file-system', description: 'Read and write files in the workspace.' },
        { name: 'database', path: '/skills/database', description: 'Query the connected SQL database.' },
      ].map(item => (
        <DataList.RowWrapper key={item.path}>
          <DataList.RowButton colEnd={-2} onClick={() => {}}>
            <DataList.NameCell>{item.name}</DataList.NameCell>
            <DataList.TextCell font="mono">{item.path}</DataList.TextCell>
            <DataList.DescriptionCell>{item.description}</DataList.DescriptionCell>
          </DataList.RowButton>
          <DataList.ActionsCell>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              tooltip={`Edit ${item.name}`}
              aria-label={`Edit ${item.name}`}
              onClick={event => event.stopPropagation()}
            >
              <IconPencil />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              tooltip={`Delete ${item.name}`}
              aria-label={`Delete ${item.name}`}
              onClick={event => event.stopPropagation()}
            >
              <TrashIcon />
            </Button>
          </DataList.ActionsCell>
        </DataList.RowWrapper>
      ))}
    </DataList>
  ),
};

type RunSortKey = 'id' | 'input' | 'status' | 'createdAt';

function sortRuns(runs: SampleRun[], key: RunSortKey, sort: DataListSort) {
  const multiplier = sort === 'asc' ? 1 : -1;
  return [...runs].sort((left, right) => left[key].localeCompare(right[key]) * multiplier);
}

/**
 * Column sorting is opt-in per column via `SortableTopCell`. The parent owns the sort state:
 * `sort` is set only on the active column, and `onSortChange` receives the next sort and the column key.
 */
export const WithSorting: Story = {
  render: function WithSortingStory() {
    const [runSort, setRunSort] = useState<{ key: RunSortKey; value: DataListSort }>({
      key: 'createdAt',
      value: 'desc',
    });
    const handleSort = (value: DataListSort, key: string) => setRunSort({ key: key as RunSortKey, value });
    const sortFor = (key: RunSortKey) => (runSort.key === key ? runSort.value : undefined);

    return (
      <DataList columns={COLUMNS}>
        <DataList.Top>
          <DataList.SortableTopCell sortKey="id" sort={sortFor('id')} onSortChange={handleSort}>
            ID
          </DataList.SortableTopCell>
          <DataList.SortableTopCell sortKey="input" sort={sortFor('input')} onSortChange={handleSort}>
            Input
          </DataList.SortableTopCell>
          <DataList.SortableTopCell sortKey="status" sort={sortFor('status')} onSortChange={handleSort}>
            Status
          </DataList.SortableTopCell>
          <DataList.SortableTopCell sortKey="createdAt" sort={sortFor('createdAt')} onSortChange={handleSort}>
            Date
          </DataList.SortableTopCell>
          <DataList.TopCell>Time</DataList.TopCell>
        </DataList.Top>
        {sortRuns(SAMPLE_RUNS, runSort.key, runSort.value).map(run => (
          <DataList.RowButton key={run.id} onClick={() => {}}>
            <RunCells run={run} />
          </DataList.RowButton>
        ))}
      </DataList>
    );
  },
};

export const Empty: Story = {
  render: () => (
    <DataList columns={COLUMNS}>
      <RunsHeader />
      <DataList.NoMatch message="No runs match your search" />
    </DataList>
  ),
};

/** Rows still loading inside the real list: its header stays, and bars follow each column's `align`. */
export const Loading: Story = {
  render: () => (
    <DataList columns="minmax(0,1fr) 8rem 8rem">
      <DataList.Top>
        <DataList.TopCell>Model</DataList.TopCell>
        <DataList.TopCell align="center">Streamed</DataList.TopCell>
        <DataList.TopCell align="end">Duration</DataList.TopCell>
      </DataList.Top>
      <DataList.LoadingRows label="Loading runs" columns={[{}, { align: 'center' }, { align: 'end' }]} />
    </DataList>
  ),
};

/** The whole list while the real one isn't mounted yet, with its column labels. */
export const LoadingSkeleton: Story = {
  render: () => (
    <DataListSkeleton
      label="Loading runs"
      columns="minmax(0,1fr) 8rem 8rem"
      headers={['Model', { label: 'Streamed', align: 'center' }, { label: 'Duration', align: 'end' }]}
    />
  ),
};

/** Horizontal and vertical scrolling with a sticky header and first column. */
export const StickyOverflow: Story = {
  render: () => (
    <div className="max-w-190">
      <DataList
        columns="minmax(12rem,auto) auto auto auto auto auto auto auto"
        mask={{ left: false }}
        className="max-h-80"
      >
        <DataList.Top>
          <DataList.TopCell sticky="start">Resource</DataList.TopCell>
          <DataList.TopCell align="end">Input</DataList.TopCell>
          <DataList.TopCell align="end">Output</DataList.TopCell>
          <DataList.TopCell align="end">Cache read</DataList.TopCell>
          <DataList.TopCell align="end">Cache write</DataList.TopCell>
          <DataList.TopCell align="end">Latency</DataList.TopCell>
          <DataList.TopCell align="end">Runs</DataList.TopCell>
          <DataList.TopCell align="end">Cost</DataList.TopCell>
        </DataList.Top>
        {Array.from({ length: 12 }, (_, index) => (
          <DataList.RowButton key={index} onClick={() => {}}>
            <DataList.RowHeaderCell>Resource {index + 1}</DataList.RowHeaderCell>
            <DataList.NumberCell>{(index * 1300 + 6200).toLocaleString()}</DataList.NumberCell>
            <DataList.NumberCell>{(index * 840 + 2100).toLocaleString()}</DataList.NumberCell>
            <DataList.NumberCell>{(index * 260 + 900).toLocaleString()}</DataList.NumberCell>
            <DataList.NumberCell>{(index * 120 + 300).toLocaleString()}</DataList.NumberCell>
            <DataList.NumberCell>{180 + index * 24}ms</DataList.NumberCell>
            <DataList.NumberCell>{(index + 1) * 17}</DataList.NumberCell>
            <DataList.NumberCell highlight>${(index * 0.014 + 0.008).toFixed(3)}</DataList.NumberCell>
          </DataList.RowButton>
        ))}
      </DataList>
    </div>
  ),
};

export const WithSubheaders: Story = {
  render: () => (
    <DataList columns={COLUMNS}>
      <RunsHeader />
      <DataList.Subheader>
        Today <DataList.SubHeading>2 runs</DataList.SubHeading>
      </DataList.Subheader>
      {SAMPLE_RUNS.slice(0, 2).map(run => (
        <DataList.RowButton key={run.id} onClick={() => {}}>
          <RunCells run={run} />
        </DataList.RowButton>
      ))}
      <DataList.Subheader>
        Yesterday <DataList.SubHeading>2 runs</DataList.SubHeading>
      </DataList.Subheader>
      {SAMPLE_RUNS.slice(2).map(run => (
        <DataList.RowButton key={run.id} onClick={() => {}}>
          <RunCells run={run} />
        </DataList.RowButton>
      ))}
    </DataList>
  ),
};

export const WithGroups: Story = {
  render: () => (
    <DataList columns={COLUMNS}>
      <RunsHeader />
      <DataList.Group aria-label="Running">
        <DataList.Subheader>Running</DataList.Subheader>
        {SAMPLE_RUNS.slice(0, 2).map(run => (
          <DataList.RowButton key={run.id} onClick={() => {}}>
            <RunCells run={run} />
          </DataList.RowButton>
        ))}
        <Button variant="ghost" size="sm" className="justify-self-center">
          Load more runs
        </Button>
      </DataList.Group>
      <DataList.Group aria-label="Finished">
        <DataList.Subheader>Finished</DataList.Subheader>
        <DataList.NoMatch message="Nothing finished yet" />
      </DataList.Group>
    </DataList>
  ),
};

/** Roving focus with ArrowUp, ArrowDown, Home, End, PageUp and PageDown. */
export const KeyboardNavigation: Story = {
  render: function KeyboardNavigationStory() {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const { activeIndex, getRowProps } = useTableKeydown({
      count: SAMPLE_RUNS.length,
      containerRef,
    });

    return (
      <div ref={containerRef}>
        <DataList columns={COLUMNS}>
          <RunsHeader />
          {SAMPLE_RUNS.map((run, index) => (
            <DataList.RowButton
              key={run.id}
              featured={index === activeIndex}
              onClick={() => {}}
              {...getRowProps(index)}
            >
              <RunCells run={run} />
            </DataList.RowButton>
          ))}
        </DataList>
      </div>
    );
  },
};
