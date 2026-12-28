import type { MastraProject, PlatformDataset } from '@mastra/platform';
import { errorState, stateView } from '../components/chrome.js';
import type { ViewState } from '../components/chrome.js';
import { isKey } from '../components/keys.js';
import { Screen } from '../components/screen.js';
import type { Env } from '../components/screen.js';
import { block, columns, fitLine, paint } from '../components/style.js';
import { formatAgo, formatDuration, formatTime, payloadText, wrapLines } from '../format.js';
import {
  elapsed,
  experimentGauge,
  experimentHero,
  experimentsPanel,
  resultGauge,
  resultHero,
  resultsPanel,
} from './development-charts.js';
import type { Experiment, ExperimentResult } from './development-charts.js';
import { clean, itemList, listWindowStart, orDash } from './infrastructure.js';
import type { Item } from './infrastructure.js';

type DatasetRecord = Awaited<ReturnType<MastraProject['datasets']['list']>>['datasets'][number];

const PAGE_SIZE = 20;

/** A result's application data, shown only when the user asks for it. */
interface Payload {
  input: unknown;
  output: unknown;
  groundTruth: unknown;
  error: unknown;
}

interface Row extends Item {
  /** Breadcrumb name when the row is opened. */
  name: string;
  payload?: Payload;
  experiment?: Experiment;
  result?: ExperimentResult;
}

/** One step of the drill-down: every dataset, one dataset's experiments, or one experiment's results. */
interface Level {
  kind: 'datasets' | 'experiments' | 'results';
  datasetId?: string;
  experimentId?: string;
  /** Breadcrumb names of the opened dataset and experiment. */
  path: string[];
  page: number;
  /** Bumped to read the level again. */
  reloads: number;
  /** The page/reload a read is in flight for; a different value means a newer read replaced it. */
  pending?: string;
  /** The page/reload the rows were read for; equal means there's nothing to fetch. */
  loaded?: string;
  rows: Row[];
  hasMore: boolean;
  total?: number;
  state?: ViewState;
  staleReason?: string;
  loadedAt?: string;
  selectedId?: string;
  fallback: number;
}

const unfinished = new Set(['pending', 'running']);

const nouns: Record<Level['kind'], string> = { datasets: 'datasets', experiments: 'experiments', results: 'results' };
const widths: Record<Level['kind'], number[]> = {
  datasets: [20, 4, 12],
  experiments: [16, 10, 9],
  results: [10, 12, 8],
};

const headers: Record<Level['kind'], string[]> = {
  datasets: ['name', 'ver', 'updated'],
  experiments: ['experiment', 'status', 'items'],
  results: ['result', 'item', 'took'],
};

/** The bar column after the cells: each experiment's item split, each result's time. */
const gauges: Partial<Record<Level['kind'], { width: number; label: string }>> = {
  experiments: { width: 12, label: 'passed' },
  results: { width: 10, label: '' },
};

/** Colours experiment states with the shared status palette. */
const tone = (status: string) =>
  status === 'completed' ? 'success' : status === 'failed' ? 'failed' : unfinished.has(status) ? 'queued' : 'stopped';

/**
 * The project's datasets and experiments: read-only inventory of what exists, how experiments went
 * and, on request, each result's input and output. Deploy history lives under Infrastructure.
 */
export class Development extends Screen {
  /** How often unfinished experiments are re-read while visible; tests shorten it. */
  static pollInterval = 5000;

  #visible = false;
  #stack: Level[] = [level('datasets', [])];
  #datasets = new Map<string, Promise<PlatformDataset>>();
  /** The result whose input and output are shown. */
  #payload?: string;
  #detailScroll = 0;
  #height = 24;
  /** Charts over experiments and results; `g` hides them for more rows. */
  #graphs = true;
  /** Where the last render put the visible list rows, so clicks can land on them. */
  #listLayout?: { top: number; start: number; count: number; listWidth: number };

  constructor(
    env: Env,
    private readonly project: MastraProject,
  ) {
    super(env);
    this.changed();
  }

  set visible(visible: boolean) {
    if (this.#visible === visible) return;
    this.#visible = visible;
    this.changed();
  }

  protected override onRefresh(): void {
    if (this.#visible) this.#reload();
  }

  #level(): Level {
    return this.#stack.at(-1)!;
  }

  #reload() {
    const current = this.#level();
    if (current.kind === 'datasets') this.#datasets.clear();
    current.reloads++;
    this.changed();
  }

  #dataset(id: string): Promise<PlatformDataset> {
    let dataset = this.#datasets.get(id);
    if (!dataset) {
      dataset = this.project.datasets.get({ id });
      dataset.catch(() => this.#datasets.delete(id));
      this.#datasets.set(id, dataset);
    }
    return dataset;
  }

  async #fetch(current: Level): Promise<{ rows: Row[]; hasMore: boolean; total?: number }> {
    const page = { page: current.page, perPage: PAGE_SIZE };
    if (current.kind === 'datasets') {
      const { datasets, pagination } = await this.project.datasets.list(page);
      return { rows: datasets.map(datasetRow), hasMore: pagination.hasMore, total: pagination.total };
    }
    const dataset = await this.#dataset(current.datasetId!);
    if (current.kind === 'experiments') {
      const { experiments, pagination } = await dataset.listExperiments(page);
      return { rows: experiments.map(experimentRow), hasMore: pagination.hasMore, total: pagination.total };
    }
    const { results, pagination } = await dataset.listExperimentResults({
      experimentId: current.experimentId!,
      ...page,
    });
    return { rows: results.map(resultRow), hasMore: pagination.hasMore, total: pagination.total };
  }

  protected override effects(): void {
    const current = this.#level();
    const token = `${current.page}:${current.reloads}`;
    this.effect('list', [this.#visible, current, token], () => {
      if (!this.#visible || current.loaded === token || current.pending === token) return;
      current.pending = token;
      const kept = current.rows;
      if (!kept.length) current.state = { kind: 'loading', message: `Loading ${nouns[current.kind]}…` };
      this.#fetch(current)
        .then(result => {
          if (current.pending !== token) return;
          Object.assign(current, result, {
            pending: undefined,
            loaded: token,
            staleReason: undefined,
            loadedAt: new Date().toISOString(),
            state: result.rows.length ? undefined : { kind: 'empty', message: emptyMessage(current) },
          });
          this.changed();
        })
        .catch(error => {
          if (current.pending !== token) return;
          const failure = errorState(error);
          Object.assign(current, { pending: undefined, loaded: token });
          if (kept.length) current.staleReason = failure.message;
          else current.state = failure;
          this.changed();
        });
      // Leaving the level or the section drops the read; its answer is ignored.
      return () => {
        if (current.pending === token) current.pending = undefined;
      };
    });

    const moving = this.#visible && current.kind === 'experiments' && current.rows.some(row => row.status === 'queued');
    this.effect('poll', [moving, current], () => {
      if (!moving) return;
      const timer = setInterval(() => {
        current.reloads++;
        this.changed();
      }, Development.pollInterval);
      return () => clearInterval(timer);
    });
  }

  #cursor(): number {
    const current = this.#level();
    if (!current.rows.length) return 0;
    const index = current.selectedId ? current.rows.findIndex(row => row.id === current.selectedId) : -1;
    return index >= 0 ? index : Math.min(current.fallback, current.rows.length - 1);
  }

  #select(index: number) {
    const current = this.#level();
    if (!current.rows.length) return;
    const next = Math.max(0, Math.min(current.rows.length - 1, index));
    current.selectedId = current.rows[next]!.id;
    current.fallback = next;
    this.#detailScroll = 0;
  }

  handleKey(data: string): boolean {
    const current = this.#level();
    const cursor = this.#cursor();
    const row = current.rows[cursor];
    if (isKey(data, 'escape') || isKey(data, 'left')) {
      if (this.#payload) this.#payload = undefined;
      else if (this.#stack.length > 1) this.#stack.pop();
      else return false;
      this.#detailScroll = 0;
    } else if (isKey(data, 'up')) this.#select(cursor - 1);
    else if (isKey(data, 'down')) this.#select(cursor + 1);
    else if (isKey(data, 'pageUp')) this.#detailScroll = Math.max(0, this.#detailScroll - this.#pageSize());
    else if (isKey(data, 'pageDown')) this.#detailScroll += this.#pageSize();
    else if (isKey(data, 'enter') || isKey(data, 'right')) {
      if (!row) return true;
      this.#detailScroll = 0;
      if (current.kind === 'datasets') this.#stack.push(level('experiments', [row.name], { datasetId: row.id }));
      else if (current.kind === 'experiments')
        this.#stack.push(
          level('results', [...current.path, row.name], { datasetId: current.datasetId, experimentId: row.id }),
        );
      else this.#payload = this.#payload === row.id ? undefined : row.id;
    } else if (data === 'n' && current.hasMore && !current.pending) {
      current.page++;
      current.selectedId = undefined;
      current.fallback = 0;
      this.#payload = undefined;
    } else if (data === 'p' && current.page > 0 && !current.pending) {
      current.page--;
      current.selectedId = undefined;
      current.fallback = 0;
      this.#payload = undefined;
    } else if (data === 'r') this.#reload();
    else if (data === 'g' && current.kind !== 'datasets') this.#graphs = !this.#graphs;
    else return isKey(data, 'tab') || /^[0-9]$/.test(data) ? false : /^[\x20-\x7e]$/.test(data);
    this.changed();
    return true;
  }

  #pageSize() {
    return Math.max(1, this.#height - 6);
  }

  /** A click selects the row under it; a second click on the selected row opens it, like Enter. */
  click(row: number, col: number): boolean {
    const layout = this.#listLayout;
    if (!layout || col >= layout.listWidth) return false;
    if (row < layout.top || row >= layout.top + layout.count) return false;
    const index = layout.start + (row - layout.top);
    if (!this.#level().rows[index]) return false;
    if (index === this.#cursor()) this.handleKey('\r');
    else {
      this.#select(index);
      this.changed();
    }
    return true;
  }

  /** The wheel moves the selection over the list and scrolls over the detail pane. */
  wheel(direction: 1 | -1, _row: number, col: number): boolean {
    if (this.#listLayout && col < this.#listLayout.listWidth) this.#select(this.#cursor() + direction);
    else this.#detailScroll = Math.max(0, this.#detailScroll + direction * 3);
    this.changed();
    return true;
  }

  render(width: number, height: number, _focused: boolean): string[] {
    const { theme } = this.env;
    this.#height = height;
    const current = this.#level();
    const cursor = this.#cursor();
    const rows = current.rows;
    const crumbs = ['Datasets', ...current.path].map(clean).join(' › ');
    const pages =
      current.page > 0 || current.hasMore ? ` · page ${current.page + 1}${current.hasMore ? ', more' : ''}` : '';
    const count = current.total != null ? ` · ${current.total} ${nouns[current.kind]}` : '';
    const updated = current.loadedAt ? ` · updated ${formatAgo(current.loadedAt)}` : '';
    const loading = current.pending && rows.length ? ' · refreshing…' : '';
    const status = fitLine(paint(`${crumbs}${count}${pages}${updated}${loading}`, { color: theme.muted }), width);
    const note = fitLine(
      paint('Read-only. Experiments run a dataset version; results hold each item and its scores.', {
        color: theme.muted,
      }),
      width,
    );
    const stale = current.staleReason
      ? wrapLines(`● Stale: refresh failed — ${current.staleReason}`, width - 1)
          .slice(0, 2)
          .map(line => fitLine(paint(line, { color: theme.error }), width))
      : [];

    const bodyHeight = Math.max(1, height - 4 - stale.length);
    let body: string[];
    this.#listLayout = undefined;
    if (current.state && !rows.length) body = stateView(theme, width, current.state);
    else {
      // A result's data needs the room, so the charts step aside while it's open.
      const chart =
        this.#graphs && !this.#payload && bodyHeight >= 16
          ? this.#panel(current, width).slice(0, Math.floor(bodyHeight / 3))
          : [];
      const top = chart.length ? [...chart, ''] : [];
      const listHeight = bodyHeight - top.length;
      const gauge = gauges[current.kind];
      const listWidth = Math.max(
        28,
        Math.min(56 + (gauge ? gauge.width + 1 : 0), Math.floor(width * (gauge ? 0.55 : 0.45))),
      );
      const detailWidth = Math.max(1, width - listWidth - 3);
      const start = listWindowStart(cursor, rows.length, listHeight, true);
      this.#listLayout = {
        top: 4 + stale.length + top.length,
        start,
        count: Math.max(0, Math.min(Math.max(1, listHeight - 1), rows.length - start)),
        listWidth,
      };
      body = [
        ...top.map(line => fitLine(line, width)),
        ...columns(
          [
            {
              lines: itemList(
                theme,
                rows,
                cursor,
                widths[current.kind],
                listWidth,
                listHeight,
                gauge ? [...headers[current.kind], gauge.label] : headers[current.kind],
                false,
                gauge?.width ?? 0,
              ),
              width: listWidth,
            },
            { lines: Array.from({ length: listHeight }, () => paint(' │ ', { color: theme.borderMuted })), width: 3 },
            { lines: this.#detail(rows[cursor], detailWidth, listHeight), width: detailWidth },
          ],
          listHeight,
        ),
      ];
    }
    const row = rows[cursor];
    const hints = [
      '↑↓ select',
      row && current.kind === 'datasets' ? 'Enter experiments' : '',
      row && current.kind === 'experiments' ? 'Enter results' : '',
      row && current.kind === 'results' ? (this.#payload === row.id ? 'Enter hide data' : 'Enter input/output') : '',
      current.hasMore ? 'n next page' : '',
      current.page > 0 ? 'p previous page' : '',
      current.kind !== 'datasets' && rows.length ? (this.#graphs ? 'g hide graphs' : 'g graphs') : '',
      'PgUp/PgDn scroll',
      this.#payload || this.#stack.length > 1 ? 'Esc back' : 'Esc navigation',
    ]
      .filter(Boolean)
      .join(' · ');
    return block(
      [status, note, ...stale, '', ...block(body, bodyHeight), fitLine(paint(hints, { color: theme.muted }), width)],
      height,
    );
  }

  /** Charts drawn from the loaded page: pass rates across experiments, or one experiment's results. */
  #panel(current: Level, width: number): string[] {
    const { theme } = this.env;
    if (current.kind === 'experiments')
      return experimentsPanel(
        current.rows.flatMap(row => (row.experiment ? [row.experiment] : [])),
        width,
        theme,
      );
    if (current.kind === 'results')
      return resultsPanel(
        current.rows.flatMap(row => (row.result ? [row.result] : [])),
        width,
        theme,
      );
    return [];
  }

  #detail(row: Row | undefined, width: number, height: number): string[] {
    const { theme } = this.env;
    if (!row) return [];
    const siblings = this.#level().rows;
    const lines: string[] = row.experiment
      ? [
          ...experimentHero(
            row.experiment,
            siblings.flatMap(other => (other.experiment ? [other.experiment] : [])),
            width,
            theme,
          ),
          '',
        ]
      : row.result
        ? [
            ...resultHero(
              row.result,
              siblings.flatMap(other => (other.result ? [other.result] : [])),
              width,
              theme,
            ),
            '',
          ]
        : [];
    const labelWidth = Math.min(16, Math.max(...row.details.map(([label]) => label.length)) + 1);
    for (const [label, value] of row.details) {
      wrapLines(value, Math.max(1, width - labelWidth)).forEach((part, index) => {
        lines.push(
          fitLine(
            paint(index === 0 ? label.padEnd(labelWidth) : ' '.repeat(labelWidth), { color: theme.muted }) +
              paint(part, { color: label === 'Error' ? theme.error : theme.text }),
            width,
          ),
        );
      });
    }
    if (row.payload && this.#payload === row.id) {
      lines.push(
        '',
        ...wrapLines(
          paint(
            'Application data. Credential-like fields and URL tokens are redacted; other text is shown as stored.',
            {
              color: theme.warning,
            },
          ),
          width,
        ),
      );
      const sections: [string, unknown][] = [
        ['Input', row.payload.input],
        ['Output', row.payload.output],
        ['Ground truth', row.payload.groundTruth],
        ['Error', row.payload.error],
      ];
      for (const [title, value] of sections) {
        if (value === null || value === undefined) continue;
        lines.push(
          '',
          fitLine(paint(title, { color: title === 'Error' ? theme.error : theme.accent, bold: true }), width),
        );
        lines.push(...wrapLines(paint(payloadText(value), { color: theme.secondary }), width));
      }
    }
    const scroll = Math.min(this.#detailScroll, Math.max(0, lines.length - height));
    return lines.slice(scroll, scroll + height).map(line => fitLine(line, width));
  }
}

function level(kind: Level['kind'], path: string[], ids: { datasetId?: string; experimentId?: string } = {}): Level {
  return { kind, path, ...ids, page: 0, reloads: 0, rows: [], hasMore: false, fallback: 0 };
}

function emptyMessage(current: Level): string {
  if (current.page > 0) return 'This page is empty.';
  if (current.kind === 'datasets') return 'No datasets in this project.';
  if (current.kind === 'experiments') return 'This dataset has no experiments.';
  return 'This experiment has no results yet.';
}

function date(value: Date | string | null | undefined): string {
  return value ? formatTime(value instanceof Date ? value.toISOString() : value) : '—';
}

function ago(value: Date | string | undefined): string {
  return value ? formatAgo(value instanceof Date ? value.toISOString() : value) : '—';
}

function datasetRow(dataset: DatasetRecord): Row {
  return {
    id: dataset.id,
    name: dataset.name,
    status: 'ready',
    cells: [clean(dataset.name), `v${dataset.version}`, ago(dataset.updatedAt)],
    details: [
      ['Name', clean(dataset.name)],
      ['ID', clean(dataset.id)],
      ['Description', orDash(dataset.description)],
      ['Version', String(dataset.version)],
      [
        'Target',
        dataset.targetType
          ? `${clean(dataset.targetType)} ${(dataset.targetIds ?? []).map(clean).join(', ')}`.trim()
          : '—',
      ],
      ['Tags', dataset.tags?.length ? dataset.tags.map(clean).join(', ') : '—'],
      ['Created', date(dataset.createdAt)],
      ['Updated', date(dataset.updatedAt)],
    ],
  };
}

function experimentRow(experiment: Experiment): Row {
  const name = experiment.name ? clean(experiment.name) : clean(experiment.id);
  const started = experiment.startedAt ? new Date(experiment.startedAt).getTime() : undefined;
  const completed = experiment.completedAt ? new Date(experiment.completedAt).getTime() : undefined;
  return {
    id: experiment.id,
    name,
    experiment,
    gauge: experimentGauge(experiment),
    status: tone(experiment.status),
    cells: [name, clean(experiment.status), `${experiment.succeededCount}✓ ${experiment.failedCount}✗`],
    details: [
      ['Name', name],
      ['ID', clean(experiment.id)],
      ['Status', clean(experiment.status)],
      ['Description', orDash(experiment.description)],
      [
        'Items',
        `${experiment.totalItems} total · ${experiment.succeededCount} succeeded · ${experiment.failedCount} failed · ${experiment.skippedCount} skipped`,
      ],
      ['Dataset ver.', orDash(experiment.datasetVersion)],
      [
        'Target',
        experiment.targetType
          ? `${clean(experiment.targetType)} ${orDash(experiment.targetId)}`
          : 'Submitted by the caller',
      ],
      ['Started', date(experiment.startedAt)],
      ['Completed', date(experiment.completedAt)],
      ['Duration', started !== undefined && completed !== undefined ? formatDuration(completed - started) : '—'],
    ],
  };
}

function resultRow(result: ExperimentResult): Row {
  const failed = Boolean(result.error);
  const took = elapsed(result);
  return {
    id: result.id,
    name: clean(result.itemId),
    result,
    gauge: resultGauge(result),
    status: failed ? 'error' : 'success',
    cells: [failed ? 'error' : 'ok', clean(result.itemId), took !== undefined ? formatDuration(took) : '—'],
    details: [
      ['Item', clean(result.itemId)],
      ['Result ID', clean(result.id)],
      ['Outcome', failed ? 'Failed' : 'Succeeded'],
      ...(failed ? ([['Error', clean(result.error!.message)]] as [string, string][]) : []),
      ['Review', orDash(result.status)],
      ['Tags', result.tags?.length ? result.tags.map(clean).join(', ') : '—'],
      ['Attempt', String(result.attempt + 1)],
      ['Trace', orDash(result.traceId)],
      ['Started', date(result.startedAt)],
      ['Completed', date(result.completedAt)],
    ],
    payload: { input: result.input, output: result.output, groundTruth: result.groundTruth, error: result.error },
  };
}
