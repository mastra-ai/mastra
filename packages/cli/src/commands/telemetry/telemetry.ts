import { getTelemetrySetting, setTelemetryEnabled } from '@mastra/core/telemetry';
import type { TelemetrySetting } from '@mastra/core/telemetry';
import type { Command } from 'commander';

const DOCS_URL = 'https://mastra.ai/docs/telemetry';

function describeSource(setting: TelemetrySetting): string {
  switch (setting.source) {
    case 'DO_NOT_TRACK':
      return 'set by the DO_NOT_TRACK environment variable';
    case 'MASTRA_TELEMETRY_DISABLED':
      return 'set by the MASTRA_TELEMETRY_DISABLED environment variable';
    case 'saved':
      return 'saved with `mastra telemetry`';
    case 'default':
      return 'default';
  }
}

function saveSetting(enabled: boolean): void {
  if (!setTelemetryEnabled(enabled)) {
    console.error("Couldn't save the telemetry setting to ~/.mastra/analytics.json.");
    process.exitCode = 1;
    return;
  }
  console.info(`Telemetry ${enabled ? 'enabled' : 'disabled'} for Mastra on this machine.`);
  const setting = getTelemetrySetting();
  if (setting.enabled !== enabled) {
    console.info(`It stays ${setting.enabled ? 'enabled' : 'disabled'}: ${describeSource(setting)}.`);
  }
}

export function registerTelemetryCommand(program: Command): void {
  const telemetry = program
    .command('telemetry')
    .description(`Manage anonymous telemetry for every Mastra tool on this machine (${DOCS_URL})`);

  telemetry
    .command('disable')
    .description('Stop sending anonymous telemetry')
    .action(() => saveSetting(false));

  telemetry
    .command('enable')
    .description('Send anonymous telemetry')
    .action(() => saveSetting(true));

  telemetry
    .command('status')
    .description('Show whether anonymous telemetry is sent and why')
    .action(() => {
      const setting = getTelemetrySetting();
      console.info(`Telemetry is ${setting.enabled ? 'enabled' : 'disabled'} (${describeSource(setting)}).`);
      console.info(`What Mastra collects and why: ${DOCS_URL}`);
    });
}
