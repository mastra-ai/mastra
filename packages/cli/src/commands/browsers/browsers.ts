import { InvalidArgumentError } from 'commander';
import type { Command } from 'commander';
import pc from 'picocolors';
import {
  environmentId,
  options,
  platformCommand,
  print,
  projectClient,
  table,
  wholeNumber,
} from '../platform/shared.js';
import { wrapAction } from '../utils.js';

const SECRET_URL = 'Anyone with this URL can reach the browser until it expires. Keep it private.';

export function registerBrowsersCommand(program: Command) {
  const browsers = platformCommand(program, 'browsers', 'Start and inspect hosted browser sessions on Mastra Platform');

  browsers
    .command('list')
    .description('List browser sessions in an environment')
    .option('--env <environment>', 'Environment (defaults to production)')
    .option('--all', 'Include ended and failed sessions')
    .action(
      wrapAction(async (_opts, command: Command) => {
        const opts = options<{ env?: string; all?: boolean }>(command);
        const project = await projectClient(opts);
        const all = await project.browsers.list(await environmentId(project, opts.env));
        const list = opts.all
          ? all
          : all.filter(session => session.status === 'starting' || session.status === 'running');
        print(opts, list, () => table(list, ['id', 'status', 'provider', 'region', 'startedAt']));
      }),
    );

  browsers
    .command('create')
    .description('Start a browser session. It ends after it sits idle, or with mastra browsers end')
    .option('--env <environment>', 'Environment (defaults to production)')
    .option(
      '--idle-timeout <seconds>',
      'Seconds without a connection before the session ends (default: 300)',
      wholeNumber,
    )
    .option('--max-duration <seconds>', 'Seconds after which the session ends regardless', wholeNumber)
    .option('--viewport <WIDTHxHEIGHT>', 'Window size, e.g. 1280x720', parseViewport)
    .option('--stealth', 'Make the browser harder for sites to detect, where the provider supports it')
    .option('--record', 'Record the session')
    .action(
      wrapAction(async (_opts, command: Command) => {
        const opts = options<{
          env?: string;
          idleTimeout?: number;
          maxDuration?: number;
          viewport?: { width: number; height: number };
          stealth?: boolean;
          record?: boolean;
        }>(command);
        const project = await projectClient(opts);
        const session = await project.browsers.create({
          environmentId: await environmentId(project, opts.env),
          ...(opts.idleTimeout ? { idleTimeoutSeconds: opts.idleTimeout } : {}),
          ...(opts.maxDuration ? { maxDurationSeconds: opts.maxDuration } : {}),
          ...(opts.viewport ? { viewport: opts.viewport } : {}),
          ...(opts.stealth ? { stealth: true } : {}),
          ...(opts.record ? { recording: true } : {}),
        });
        print(opts, session, () =>
          [
            `${pc.green('Started browser session')} ${session.id}`,
            pc.dim(`It ends after ${session.idleTimeoutSeconds} seconds idle.`),
            '',
            `  Watch it:     mastra browsers live-view ${session.id}`,
            `  Connect CDP:  mastra browsers cdp-url ${session.id}`,
            `  End it:       mastra browsers end ${session.id}`,
          ].join('\n'),
        );
      }),
    );

  browsers
    .command('show <sessionId>')
    .description('Show a browser session')
    .action(
      wrapAction(async (sessionId: string, _opts, command: Command) => {
        const opts = options(command);
        const session = await (await projectClient(opts)).browsers.get(sessionId);
        print(opts, session, () =>
          [
            `${pc.bold(session.id)}  ${session.status}${session.endReason ? ` (${session.endReason})` : ''}`,
            `Provider:     ${session.provider} (${session.region})`,
            `Environment:  ${session.environmentId}`,
            `Started:      ${session.startedAt ?? '-'}`,
            `Ended:        ${session.endedAt ?? '-'}`,
            `Idle timeout: ${session.idleTimeoutSeconds}s`,
            `Recording:    ${session.recording ? 'on' : 'off'}`,
            ...(session.error ? [pc.red(`Error:        ${session.error}`)] : []),
          ].join('\n'),
        );
      }),
    );

  browsers
    .command('live-view <sessionId>')
    .description('Print a URL to watch a running browser session')
    .option('--interactive', 'Let the viewer click and type, not just watch')
    .action(
      wrapAction(async (sessionId: string, _opts, command: Command) => {
        const opts = options<{ interactive?: boolean }>(command);
        const view = await (
          await projectClient(opts)
        ).browsers
          .liveView(sessionId, { readOnly: !opts.interactive })
          .catch((error: unknown) => {
            if (!opts.interactive && (error as { code?: string }).code === 'capability_unsupported') {
              throw new Error(
                "This browser's live view always lets the viewer click and type. Pass --interactive to get its URL.",
              );
            }
            throw error;
          });
        print(opts, view, () => [view.url, pc.dim(SECRET_URL)].join('\n'));
      }),
    );

  browsers
    .command('cdp-url <sessionId>')
    .description('Print a Chrome DevTools Protocol URL to drive a running browser session, e.g. with Playwright')
    .option('--ttl <seconds>', 'Seconds the URL works for (10-3600, default: 300)', wholeNumber)
    .action(
      wrapAction(async (sessionId: string, _opts, command: Command) => {
        const opts = options<{ ttl?: number }>(command);
        const cdp = await (
          await projectClient(opts)
        ).browsers.cdpUrl(sessionId, opts.ttl ? { ttlSeconds: opts.ttl } : {});
        print(opts, cdp, () => [cdp.url, pc.dim(SECRET_URL)].join('\n'));
      }),
    );

  browsers
    .command('activity <sessionId>')
    .description("Show a browser session's navigation, console and network log")
    .option('--limit <count>', 'Entries to show (1-500)', wholeNumber)
    .option('--cursor <cursor>', 'Continue from where an earlier page left off')
    .action(
      wrapAction(async (sessionId: string, _opts, command: Command) => {
        const opts = options<{ limit?: number; cursor?: string }>(command);
        const activity = await (
          await projectClient(opts)
        ).browsers.activity(sessionId, {
          ...(opts.limit ? { limit: opts.limit } : {}),
          ...(opts.cursor ? { cursor: opts.cursor } : {}),
        });
        print(opts, activity, () =>
          [
            table(activity.entries, ['at', 'kind', 'level', 'message']),
            ...(activity.nextCursor
              ? ['', pc.dim(`More: mastra browsers activity ${sessionId} --cursor ${activity.nextCursor}`)]
              : []),
          ].join('\n'),
        );
      }),
    );

  browsers
    .command('recordings <sessionId>')
    .description("List a browser session's recordings")
    .action(
      wrapAction(async (sessionId: string, _opts, command: Command) => {
        const opts = options(command);
        const recordings = await (await projectClient(opts)).browsers.recordings(sessionId);
        print(opts, recordings, () => table(recordings, ['recordingId', 'format', 'status', 'startedAt', 'endedAt']));
      }),
    );

  browsers
    .command('end <sessionId>')
    .description('End a browser session')
    .action(
      wrapAction(async (sessionId: string, _opts, command: Command) => {
        const opts = options(command);
        const session = await (await projectClient(opts)).browsers.end(sessionId);
        print(opts, session, () => `${pc.green('Ended browser session')} ${session.id}`);
      }),
    );

  browsers
    .command('usage')
    .description('Show browser usage in an environment')
    .option('--env <environment>', 'Environment (defaults to production)')
    .option('--days <days>', 'Days to look back (1-90, default: 30)', wholeNumber)
    .action(
      wrapAction(async (_opts, command: Command) => {
        const opts = options<{ env?: string; days?: number }>(command);
        const project = await projectClient(opts);
        const usage = await project.browsers.usage(
          await environmentId(project, opts.env),
          opts.days ? { days: opts.days } : {},
        );
        print(opts, usage, () =>
          [
            `${usage.sessions} sessions (${usage.failed} failed, ${usage.live} running)`,
            `${Math.round(usage.browserSeconds / 60)} browser minutes`,
          ].join('\n'),
        );
      }),
    );

  browsers
    .command('capabilities')
    .description('Show what hosted browsers support in this project')
    .action(
      wrapAction(async (_opts, command: Command) => {
        const opts = options(command);
        const caps = await (await projectClient(opts)).browsers.capabilities();
        print(opts, caps, () =>
          [
            `Region:       ${caps.region}`,
            `Stealth:      ${caps.stealth ? 'yes' : 'no'}`,
            `Live view:    ${caps.liveView ? (caps.liveView.readOnly ? 'watch only' : 'watch and interact') : 'no'}`,
            `Recording:    ${caps.recording ? caps.recording.formats.join(', ') : 'no'}`,
            `Activity log: ${caps.activityLog ? 'yes' : 'no'}`,
            `Max idle:     ${caps.maxIdleTimeoutSeconds}s`,
            `Max duration: ${caps.maxDurationSeconds === null ? 'none' : `${caps.maxDurationSeconds}s`}`,
          ].join('\n'),
        );
      }),
    );

  return browsers;
}

function parseViewport(value: string) {
  const match = value.match(/^(\d+)x(\d+)$/);
  if (!match) throw new InvalidArgumentError('Expected WIDTHxHEIGHT, e.g. 1280x720.');
  return { width: Number(match[1]), height: Number(match[2]) };
}
