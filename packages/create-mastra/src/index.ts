#! /usr/bin/env node
import { Command } from 'commander';

import { applyCliTelemetryFlags, PosthogAnalytics, setAnalytics } from 'mastra/dist/analytics/index.js';
import {
  configureCreateCommand,
  getCreateCommandAnalyticsArgs,
  isCreateCancelledError,
  runCreateCommand,
} from 'mastra/dist/commands/create/create.js';
import type { CreateCommandOptions } from 'mastra/dist/commands/create/create.js';

import { getPackageVersion, getCreateVersionTag } from './utils.js';

applyCliTelemetryFlags();

const version = await getPackageVersion();
const analytics = new PosthogAnalytics({ version });
setAnalytics(analytics);

const program = configureCreateCommand(
  new Command()
    .name('create-mastra')
    .version(`${version}`, '-v, --version')
    .option('--no-telemetry', 'Disable anonymous telemetry'),
);

program.action(async (projectName: string | undefined, args: CreateCommandOptions) => {
  const execution = async () => {
    try {
      await runCreateCommand(projectName, args, {
        analytics,
        resolveVersionTag: () => getCreateVersionTag(version),
        loginSource: 'create-mastra',
      });
    } catch (error) {
      if (isCreateCancelledError(error)) return;
      throw error;
    }
  };

  await analytics.trackCommandExecution({
    command: 'create',
    args: getCreateCommandAnalyticsArgs(args),
    execution,
  });
});

try {
  await program.parseAsync(process.argv);
} catch (err) {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await analytics.shutdown(1000);
}
