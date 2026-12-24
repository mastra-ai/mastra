import * as p from '@clack/prompts';
import type { Command } from 'commander';
import pc from 'picocolors';
import { isInteractive } from '../../utils/interactive.js';
import { options, print } from '../platform/shared.js';
import { loadDefinitions, readDefinitions, saveDefinitions } from './definitions.js';
import type { Definitions } from './definitions.js';

interface ApplyOptions {
  app?: string;
  instance?: string;
  file?: string;
  generate?: string;
  artifact?: string;
  rollback?: boolean;
  yes?: boolean;
}

interface Plan {
  configVersion: number;
  changes: { path: string; action: 'add' | 'change' | 'join' | 'leave' | 'release' | 'return'; lines: string[] }[];
  refused: { path: string; reason: string; message: string }[];
  warning?: string;
}

const REQUEST_TIMEOUT_MS = 60_000;
const ACTIONS: Record<string, string> = {
  add: 'Add',
  change: 'Change',
  join: 'Share',
  leave: 'Leave',
  release: 'Release',
  return: 'Take back',
};

/** The service may have saved the change even though no usable answer came back. */
class NoAnswerError extends Error {}

function knowledgeClient(instanceId: string, apiKey: string) {
  const base = (process.env.MASTRA_KNOWLEDGE_API_URL?.trim() || 'https://knowledge-api.mastra.ai').replace(/\/+$/, '');
  return async <T extends Plan>(operation: string, input: object): Promise<T> => {
    let response: Response;
    let body: { result?: T; detail?: unknown } | undefined;
    try {
      response = await fetch(`${base}/v1/knowledge/${encodeURIComponent(instanceId)}/operations/${operation}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ input }),
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      body = (await response.json().catch(() => undefined)) as typeof body;
    } catch {
      throw new NoAnswerError(`Knowledge at ${base} did not answer.`);
    }
    if (response.ok && body?.result) return body.result;
    const message =
      typeof body?.detail === 'string' ? body.detail : `Knowledge answered HTTP ${response.status} without a reason.`;
    throw response.ok || response.status >= 500 ? new NoAnswerError(message) : new Error(message);
  };
}

const named = (path: string) => path.replace(/^scopes\./, 'scope ').replace(/^propertySchemas\./, 'schema ');

function planText({ changes, refused, warning }: Plan): string {
  return [
    ...changes.flatMap(({ action, path, lines }) => [
      `${pc.bold(ACTIONS[action] ?? action)} ${named(path)}`,
      ...lines.map(line => `  ${line}`),
    ]),
    ...refused.map(({ path, message }) => `${pc.red('Refused')} ${named(path)}\n  ${message}`),
    ...(warning ? [pc.yellow(warning)] : []),
  ].join('\n');
}

function checkOptions(opts: ApplyOptions): string {
  if (opts.artifact && (opts.file || opts.generate))
    throw new Error('--artifact applies a saved file. Remove --file and --generate.');
  if (opts.rollback && !opts.artifact) throw new Error('--rollback needs the saved file: pass --artifact <path>.');
  if (!opts.app) throw new Error("Pass --app <name>, the app's name on the instance.");
  return opts.app;
}

export async function applyScopes(_opts: unknown, command: Command) {
  const opts = options<ApplyOptions>(command);
  const app = checkOptions(opts);

  if (opts.generate) {
    await saveDefinitions(opts.generate, app, await loadDefinitions(opts.file));
    return print(opts, { file: opts.generate }, () => `Saved the definitions to ${opts.generate}`);
  }

  const instanceId = opts.instance ?? process.env.MASTRA_KNOWLEDGE_INSTANCE_ID;
  if (!instanceId) throw new Error('Pass --instance <id> or set MASTRA_KNOWLEDGE_INSTANCE_ID.');
  const apiKey = process.env.MASTRA_API_TOKEN;
  if (!apiKey)
    throw new Error(
      'Set MASTRA_API_TOKEN to an organization API key with knowledge:write and org:settings:manage. Your own sign-in cannot apply.',
    );

  const definitions: Definitions = opts.artifact
    ? await readDefinitions(opts.artifact, app)
    : await loadDefinitions(opts.file);
  const input = { source: app, rollback: Boolean(opts.rollback), ...definitions };
  const call = knowledgeClient(instanceId, apiKey);
  let plan: Plan & { previewId?: string } = await call<Plan & { previewId: string }>('previewCodeDefinitions', input);

  const text = planText(plan);
  if (!opts.json && text) console.info(text);
  const report = (applied: boolean, configVersion = plan.configVersion) => {
    const { changes, refused, warning } = plan;
    print(opts, { applied, configVersion, changes, refused, warning }, () =>
      applied
        ? `${pc.green('Applied.')} The instance is at config version ${configVersion}.`
        : `Nothing to change. The instance is at config version ${configVersion}.`,
    );
  };
  const stop = (message: string) => {
    if (opts.json) report(false);
    throw new Error(message);
  };
  const blocked =
    'Some of this rollback was refused. Do not launch the old release until you have settled the refused changes.';

  if (plan.refused.length && !opts.rollback) stop('Nothing was applied. Fix what was refused, then run this again.');
  if (!plan.changes.length) {
    if (plan.refused.length) stop(blocked);
    return report(false);
  }
  if (!opts.yes) {
    if (opts.json || !isInteractive()) stop('Pass --yes to apply these changes.');
    const confirmed = await p.confirm({ message: `Apply these changes to ${instanceId}?`, initialValue: false });
    if (p.isCancel(confirmed) || !confirmed) {
      p.cancel('Cancelled. Nothing was applied.');
      process.exitCode = 1;
      return;
    }
  }

  let configVersion: number;
  try {
    ({ configVersion } = await call('applyCodeDefinitions', { ...input, previewId: plan.previewId }));
  } catch (error) {
    if (!(error instanceof NoAnswerError)) throw error;
    // Look before writing again. Once the changes landed, a new preview neither lists nor refuses them.
    const now = await call<Plan>('previewCodeDefinitions', input).catch(() => undefined);
    if (!now) throw new Error(`${error.message} The changes may be applied. Run this again to check; it is safe.`);
    const sent = new Set(plan.changes.map(({ path }) => path));
    const missing = now.changes.length > 0 || now.refused.some(({ path }) => !opts.rollback || sent.has(path));
    plan = { ...plan, refused: now.refused };
    const left = planText({ ...now, warning: undefined });
    if (!opts.json && left) console.info(left);
    if (missing) {
      // The first request may still finish, so this can't say that it never will.
      stop(`${error.message} These changes are not in place yet. Run this again.`);
    }
    configVersion = now.configVersion;
  }
  report(true, configVersion);
  if (plan.refused.length) throw new Error(blocked);
}
