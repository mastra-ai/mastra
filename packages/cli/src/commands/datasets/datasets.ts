import { readFile } from 'node:fs/promises';
import type { DatasetItemPayload, ExperimentResultStatus } from '@mastra/core/storage';
import type { MastraProject } from '@mastra/platform';
import type { Command } from 'commander';
import pc from 'picocolors';
import {
  confirmDelete,
  options,
  platformCommand,
  print,
  projectClient,
  table,
  wholeNumber,
} from '../platform/shared.js';
import { parsePositiveWholeNumber, wrapAction } from '../utils.js';

type Paging = { page: string | number; limit: string | number };

export function registerDatasetsCommand(program: Command) {
  const datasets = platformCommand(program, 'datasets', "Manage the project's datasets and read its experiments");

  datasets
    .command('list')
    .description('List datasets')
    .action(
      wrapAction(async (_opts, command: Command) => {
        const opts = options(command);
        const { datasets: list } = await (await projectClient(opts)).datasets.list({ perPage: false });
        print(opts, list, () => table(list, ['id', 'name', 'version', 'description']));
      }),
    );

  datasets
    .command('create <name>')
    .description('Create a dataset')
    .option('--description <text>', 'What the dataset is for')
    .action(
      wrapAction(async (name: string, _opts, command: Command) => {
        const opts = options<{ description?: string }>(command);
        const dataset = await (
          await projectClient(opts)
        ).datasets.create({ name, ...(opts.description ? { description: opts.description } : {}) });
        print(opts, { id: dataset.id, name }, () =>
          [
            `${pc.green('Created dataset')} ${name} (${dataset.id})`,
            '',
            `  Add items: mastra datasets items add ${dataset.id} --file items.jsonl`,
          ].join('\n'),
        );
      }),
    );

  datasets
    .command('show <datasetId>')
    .description('Show a dataset')
    .action(
      wrapAction(async (datasetId: string, _opts, command: Command) => {
        const opts = options(command);
        const details = await (await (await projectClient(opts)).datasets.get({ id: datasetId })).getDetails();
        print(opts, details, () =>
          [
            `${pc.bold(details.name)} (${details.id})`,
            ...(details.description ? [details.description] : []),
            `Version: ${details.version}`,
            `Updated: ${new Date(details.updatedAt).toISOString()}`,
          ].join('\n'),
        );
      }),
    );

  datasets
    .command('delete <datasetId>')
    .description('Delete a dataset with its items')
    .option('-y, --yes', 'Delete without asking to confirm')
    .action(
      wrapAction(async (datasetId: string, _opts, command: Command) => {
        const opts = options(command);
        if (!(await confirmDelete(opts, `dataset ${datasetId} and its items`))) return;
        await (await projectClient(opts)).datasets.delete({ id: datasetId });
        print(opts, { id: datasetId, deleted: true }, () => `${pc.green('Deleted dataset')} ${datasetId}`);
      }),
    );

  const items = datasets.command('items').description("Manage a dataset's items");

  items
    .command('list <datasetId>')
    .description("List a dataset's items")
    .option('--search <text>', 'Only items whose input contains this text')
    // Not --version: the root program owns that flag and would print the CLI's version instead.
    .option('--dataset-version <version>', 'Items as they were at this dataset version', wholeNumber)
    .option('--page <page>', 'Page to show, from 1', parsePositiveWholeNumber, 1)
    .option('--limit <count>', 'Rows per page', parsePositiveWholeNumber, 20)
    .action(
      wrapAction(async (datasetId: string, _opts, command: Command) => {
        const opts = options<Paging & { search?: string; datasetVersion?: number }>(command);
        const dataset = await (await projectClient(opts)).datasets.get({ id: datasetId });
        const { page, perPage } = pageArgs(opts);
        const result = await dataset.listItems({
          page,
          perPage,
          ...(opts.search ? { search: opts.search } : {}),
          ...(opts.datasetVersion !== undefined ? { version: opts.datasetVersion } : {}),
        });
        if (Array.isArray(result)) throw new Error('Expected a page of items');
        const rows = result.items.map(item => ({
          id: item.id,
          version: item.datasetVersion,
          input: preview(item.input),
          groundTruth: preview(item.groundTruth),
        }));
        print(opts, result, () =>
          withMore(table(rows, ['id', 'version', 'input', 'groundTruth']), result.pagination.hasMore, page),
        );
      }),
    );

  items
    .command('add <datasetId>')
    .description('Add items from a JSON or JSONL file, or one item from --input')
    .option('--file <path>', 'JSON array or JSONL of items, each {"input": ..., "groundTruth": ...}')
    .option('--input <value>', 'Input of a single item: JSON, or plain text')
    .option('--ground-truth <value>', 'Expected output of a single item: JSON, or plain text')
    .action(
      wrapAction(async (datasetId: string, _opts, command: Command) => {
        const opts = options<{ file?: string; input?: string; groundTruth?: string }>(command);
        if (Boolean(opts.file) === (opts.input !== undefined)) throw new Error('Pass either --file or --input');
        if (opts.file && opts.groundTruth !== undefined) throw new Error('--ground-truth goes with --input');
        const payloads = opts.file
          ? parseItems(opts.file, await readFile(opts.file, 'utf8'))
          : [
              {
                input: jsonOrText(opts.input!),
                ...(opts.groundTruth !== undefined ? { groundTruth: jsonOrText(opts.groundTruth) } : {}),
              },
            ];
        const dataset = await (await projectClient(opts)).datasets.get({ id: datasetId });
        const added = await dataset.addItems({ items: payloads });
        print(
          opts,
          added,
          () => `${pc.green(`Added ${added.length} item${added.length === 1 ? '' : 's'}`)} to ${datasetId}`,
        );
      }),
    );

  items
    .command('delete <datasetId> <itemIds...>')
    .description('Delete items from a dataset. Earlier versions keep them')
    .action(
      wrapAction(async (datasetId: string, itemIds: string[], _opts, command: Command) => {
        const opts = options(command);
        const dataset = await (await projectClient(opts)).datasets.get({ id: datasetId });
        const deleted: string[] = [];
        for (const itemId of itemIds) {
          try {
            await dataset.deleteItem({ itemId });
          } catch (error) {
            // Deletes aren't rolled back, so say which went through before the error is printed.
            if (deleted.length) console.error(`Deleted ${deleted.join(', ')} before ${itemId} failed.`);
            throw error;
          }
          deleted.push(itemId);
        }
        print(
          opts,
          { datasetId, deleted: itemIds },
          () => `${pc.green(`Deleted ${itemIds.length} item${itemIds.length === 1 ? '' : 's'}`)} from ${datasetId}`,
        );
      }),
    );

  const experiments = datasets.command('experiments').description("Read the experiments run on the project's datasets");

  experiments
    .command('list <datasetId>')
    .description('List the experiments run on a dataset')
    .option('--page <page>', 'Page to show, from 1', parsePositiveWholeNumber, 1)
    .option('--limit <count>', 'Rows per page', parsePositiveWholeNumber, 20)
    .action(
      wrapAction(async (datasetId: string, _opts, command: Command) => {
        const opts = options<Paging>(command);
        const dataset = await (await projectClient(opts)).datasets.get({ id: datasetId });
        const { page, perPage } = pageArgs(opts);
        const result = await dataset.listExperiments({ page, perPage });
        print(opts, result, () =>
          withMore(
            table(
              result.experiments.map(e => ({ ...e, target: e.targetId ? `${e.targetType}:${e.targetId}` : null })),
              ['id', 'name', 'status', 'target', 'succeededCount', 'failedCount', 'totalItems'],
            ),
            result.pagination.hasMore,
            page,
          ),
        );
      }),
    );

  experiments
    .command('show <experimentId>')
    .description('Show an experiment')
    .action(
      wrapAction(async (experimentId: string, _opts, command: Command) => {
        const opts = options(command);
        const experiment = await findExperiment(await projectClient(opts), experimentId);
        print(opts, experiment, () =>
          [
            `${pc.bold(experiment.name ?? experiment.id)} (${experiment.id})  ${experiment.status}`,
            `Dataset:  ${experiment.datasetId} at version ${experiment.datasetVersion ?? '-'}`,
            `Target:   ${experiment.targetId ? `${experiment.targetType} ${experiment.targetId}` : '-'}`,
            `Items:    ${experiment.succeededCount} succeeded, ${experiment.failedCount} failed, ${experiment.skippedCount} skipped of ${experiment.totalItems}`,
          ].join('\n'),
        );
      }),
    );

  experiments
    .command('results <experimentId>')
    .description("List an experiment's results")
    .option('--status <status>', 'Only results with this review status: needs-review, reviewed or complete')
    .option('--page <page>', 'Page to show, from 1', parsePositiveWholeNumber, 1)
    .option('--limit <count>', 'Rows per page', parsePositiveWholeNumber, 20)
    .action(
      wrapAction(async (experimentId: string, _opts, command: Command) => {
        const opts = options<Paging & { status?: ExperimentResultStatus }>(command);
        const project = await projectClient(opts);
        const experiment = await findExperiment(project, experimentId);
        const dataset = await project.datasets.get({ id: experiment.datasetId! });
        const { page, perPage } = pageArgs(opts);
        const result = await dataset.listExperimentResults({
          experimentId,
          page,
          perPage,
          ...(opts.status ? { status: opts.status } : {}),
        });
        const rows = result.results.map(r => ({
          id: r.id,
          itemId: r.itemId,
          status: r.status,
          output: r.error ? pc.red(r.error.message) : preview(r.output),
        }));
        print(opts, result, () =>
          withMore(table(rows, ['id', 'itemId', 'status', 'output']), result.pagination.hasMore, page),
        );
      }),
    );

  experiments
    .command('compare <experimentIds...>')
    .description('Compare the scores of experiments run on the same dataset, item by item. Prints JSON')
    .option('--baseline <experimentId>', 'Experiment to compare the others against (default: the first)')
    .action(
      wrapAction(async (experimentIds: string[], _opts, command: Command) => {
        const opts = options<{ baseline?: string }>(command);
        const comparison = await (
          await projectClient(opts)
        ).datasets.compareExperiments({ experimentIds, ...(opts.baseline ? { baselineId: opts.baseline } : {}) });
        console.info(JSON.stringify(comparison, null, 2));
      }),
    );

  experiments
    .command('delete <experimentId>')
    .description('Delete an experiment with its results')
    .option('-y, --yes', 'Delete without asking to confirm')
    .action(
      wrapAction(async (experimentId: string, _opts, command: Command) => {
        const opts = options(command);
        if (!(await confirmDelete(opts, `experiment ${experimentId} and its results`))) return;
        await (await projectClient(opts)).datasets.deleteExperiment({ experimentId });
        print(opts, { id: experimentId, deleted: true }, () => `${pc.green('Deleted experiment')} ${experimentId}`);
      }),
    );

  return datasets;
}

function pageArgs(opts: Paging) {
  const page = Number(opts.page);
  const perPage = Number(opts.limit);
  if (!Number.isInteger(page) || page < 1) throw new Error('--page must be a whole number from 1');
  if (!Number.isInteger(perPage) || perPage < 1) throw new Error('--limit must be a whole number from 1');
  return { page: page - 1, perPage };
}

function withMore(output: string, hasMore: boolean, page: number) {
  return hasMore ? `${output}\n\n${pc.dim(`More: --page ${page + 2}`)}` : output;
}

async function findExperiment(project: MastraProject, experimentId: string) {
  const experiment = await project.datasets.getExperiment({ experimentId });
  if (!experiment) throw new Error(`Experiment ${experimentId} not found`);
  return experiment;
}

function jsonOrText(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** Items from a JSON array, or one JSON object per line. Each needs an `input`. */
function parseItems(path: string, text: string): DatasetItemPayload[] {
  let rows: unknown[];
  const trimmed = text.trim();
  try {
    rows = trimmed.startsWith('[')
      ? (JSON.parse(trimmed) as unknown[])
      : trimmed
          .split('\n')
          .filter(line => line.trim())
          .map(line => JSON.parse(line));
  } catch (error) {
    throw new Error(`${path} is not a JSON array or JSONL: ${(error as Error).message}`);
  }
  rows.forEach((row, i) => {
    if (!row || typeof row !== 'object' || !('input' in row)) {
      throw new Error(`Item ${i + 1} in ${path} has no "input"`);
    }
  });
  if (rows.length === 0) throw new Error(`${path} has no items`);
  return rows as DatasetItemPayload[];
}

function preview(value: unknown) {
  if (value === undefined || value === null) return null;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}
