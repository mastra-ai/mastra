import type { GatewayRegion, GatewaySpendLimit, GatewayUsageDimension } from '@mastra/platform';
import { InvalidArgumentError } from 'commander';
import type { Command } from 'commander';
import pc from 'picocolors';
import { collect } from '../api/index.js';
import { options, platformCommand, print, projectClient, table } from '../platform/shared.js';
import { wrapAction } from '../utils.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export function registerGatewayCommand(program: Command) {
  const gateway = platformCommand(program, 'gateway', "Manage the project's Mastra Gateway keys and usage");
  const keys = gateway.command('keys').description('Manage Gateway API keys');

  keys
    .command('list')
    .description("List the project's Gateway keys, revoked ones included")
    .action(
      wrapAction(async (_opts, command: Command) => {
        const opts = options(command);
        const list = await (await projectClient(opts)).gateway.listKeys();
        print(opts, list, () => table(list, ['keyId', 'label', 'keyPrefix', 'region', 'revoked']));
      }),
    );

  keys
    .command('create <label>')
    .description('Create a Gateway key. Its secret is printed once')
    .option('--region <region>', 'Region the key serves, us or eu (default: us)', parseRegion)
    .option('--expires-on <date>', 'Last day the key works, YYYY-MM-DD')
    .option('--model <id>', 'Model the key may call, e.g. openai/gpt-5-mini (repeatable; default: all)', collect, [])
    .option('--no-failover', "Don't fail over to another provider when one is down")
    .option('--zero-data-retention', 'Only route to providers that keep no request data')
    .option('--spend-limit <usd>', 'Spend cap in USD, e.g. 25 or 7.50')
    .option('--spend-reset <period>', 'How often the spend cap resets, e.g. day, 7day or month (default: never)')
    .action(
      wrapAction(async (label: string, _opts, command: Command) => {
        const opts = options<{
          region?: GatewayRegion;
          expiresOn?: string;
          model: string[];
          failover: boolean;
          zeroDataRetention?: boolean;
          spendLimit?: string;
          spendReset?: string;
        }>(command);
        const spendLimit = parseSpendLimit(opts.spendLimit, opts.spendReset);
        const created = await (
          await projectClient(opts)
        ).gateway.createKey({
          label,
          ...(opts.region ? { region: opts.region } : {}),
          ...(opts.expiresOn ? { expiresOn: opts.expiresOn } : {}),
          ...(opts.model.length ? { allowedModels: opts.model } : {}),
          ...(opts.failover ? {} : { disableFailover: true }),
          ...(opts.zeroDataRetention ? { zeroDataRetention: true } : {}),
          ...(spendLimit ? { spendLimit } : {}),
        });
        print(opts, created, () =>
          [
            `${pc.green('Created Gateway key')} ${label} (${created.keyId})`,
            `MASTRA_GATEWAY_API_KEY=${created.apiKey}`,
            pc.dim('This is the only time the key is shown.'),
          ].join('\n'),
        );
      }),
    );

  keys
    .command('update <keyId>')
    .description("Change a Gateway key's label or spend cap")
    .option('--label <label>', 'New label')
    .option('--spend-limit <usd>', 'New spend cap in USD')
    .option('--spend-reset <period>', 'How often the spend cap resets, e.g. day, 7day or month (default: never)')
    .option('--no-spend-limit', 'Remove the spend cap')
    .option('--expected-revision <revision>', "Refuse the change if the key's policyRevision has moved on")
    .action(
      wrapAction(async (keyId: string, _opts, command: Command) => {
        const opts = options<{
          label?: string;
          spendLimit?: string | false;
          spendReset?: string;
          expectedRevision?: string;
        }>(command);
        const spendLimit = opts.spendLimit === false ? null : parseSpendLimit(opts.spendLimit, opts.spendReset);
        if (opts.label === undefined && spendLimit === undefined) {
          throw new Error('Pass --label, --spend-limit or --no-spend-limit');
        }
        const key = await (
          await projectClient(opts)
        ).gateway.updateKey(keyId, {
          ...(opts.label !== undefined ? { label: opts.label } : {}),
          ...(spendLimit !== undefined ? { spendLimit } : {}),
          ...(opts.expectedRevision ? { expectedRevision: opts.expectedRevision } : {}),
        });
        print(opts, key, () => `${pc.green('Updated Gateway key')} ${key.label} (${keyId})`);
      }),
    );

  keys
    .command('revoke <keyId>')
    .description('Revoke a Gateway key. Requests made with it fail from then on')
    .action(
      wrapAction(async (keyId: string, _opts, command: Command) => {
        const opts = options(command);
        await (await projectClient(opts)).gateway.revokeKey(keyId);
        print(opts, { keyId, revoked: true }, () => `${pc.green('Revoked Gateway key')} ${keyId}`);
      }),
    );

  keys
    .command('budget <keyId>')
    .description("Show how much of a Gateway key's spend cap is used")
    .action(
      wrapAction(async (keyId: string, _opts, command: Command) => {
        const opts = options(command);
        const budget = await (await projectClient(opts)).gateway.keyBudget(keyId);
        print(opts, budget, () =>
          budget
            ? [
                `Spent $${budget.spentUsd} of $${budget.policy.limitUsd} (held $${budget.heldUsd}, remaining $${budget.remainingUsd})`,
                pc.dim(`Window: ${budget.window.startsAt} to ${budget.window.endsAt ?? 'no reset'}`),
              ].join('\n')
            : pc.dim('This key has no spend limit.'),
        );
      }),
    );

  gateway
    .command('models')
    .description('List the models the Gateway serves')
    .option('--region <region>', 'Only models served in this region, us or eu', parseRegion)
    .action(
      wrapAction(async (_opts, command: Command) => {
        const opts = options<{ region?: GatewayRegion }>(command);
        const models = await (await projectClient(opts)).gateway.listModels(opts.region ? { region: opts.region } : {});
        print(opts, models, () =>
          table(
            models.map(m => ({ id: m.id, regions: m.regions.join(', ') })),
            ['id', 'regions'],
          ),
        );
      }),
    );

  gateway
    .command('usage')
    .description("Show the project's Gateway usage")
    .option('--from <date>', 'Start, as an ISO date or time (default: 7 days ago)')
    .option('--to <date>', 'End, as an ISO date or time (default: now)')
    .option('--group-by <dimension>', 'total, hour, day, api_key, model or endpoint', 'total')
    .option('--attempts', 'Count provider attempts and tokens instead of requests')
    .option('--key <keyId>', 'Only requests made with this key')
    .option('--model <id>', 'Only requests for this model')
    .action(
      wrapAction(async (_opts, command: Command) => {
        const opts = options<{
          from?: string;
          to?: string;
          groupBy: GatewayUsageDimension;
          attempts?: boolean;
          key?: string;
          model?: string;
        }>(command);
        const now = new Date();
        const rows = await (
          await projectClient(opts)
        ).gateway.usage({
          from: opts.from ?? new Date(now.getTime() - 7 * DAY_MS),
          to: opts.to ?? now,
          view: opts.attempts ? 'attempts' : 'requests',
          groupBy: opts.groupBy,
          ...(opts.key ? { keyId: opts.key } : {}),
          ...(opts.model ? { model: opts.model } : {}),
        });
        print(opts, rows, () =>
          opts.attempts
            ? table(
                rows.map(row => ({
                  ...row,
                  inputTokens: 'inputTokens' in row ? row.inputTokens.sum : undefined,
                  outputTokens: 'outputTokens' in row ? row.outputTokens.sum : undefined,
                })),
                ['dimension', 'attempts', 'servedAttempts', 'inputTokens', 'outputTokens'],
              )
            : table(rows, ['dimension', 'requests', 'errors', 'delivered', 'averageLatencyMs']),
        );
      }),
    );

  return gateway;
}

function parseRegion(value: string): GatewayRegion {
  if (value !== 'us' && value !== 'eu') throw new InvalidArgumentError('Expected us or eu.');
  return value;
}

/** `--spend-limit 25 --spend-reset 7day` → a limit of $25 that resets every 7 days. */
function parseSpendLimit(limitUsd: string | undefined, reset: string | undefined): GatewaySpendLimit | undefined {
  if (limitUsd === undefined) {
    if (reset !== undefined) throw new Error('--spend-reset needs --spend-limit');
    return undefined;
  }
  if (!/^\d+(\.\d{1,2})?$/.test(limitUsd)) throw new Error('--spend-limit must be an amount in USD, e.g. 25 or 7.50');
  if (reset === undefined) return { limitUsd };
  const match = reset.match(/^(\d+)?\s*(hour|day|week|month)s?$/);
  if (!match) throw new Error('--spend-reset must be a period like day, 7day or month');
  return { limitUsd, reset: { every: Number(match[1] ?? 1), unit: match[2] as 'hour' | 'day' | 'week' | 'month' } };
}
