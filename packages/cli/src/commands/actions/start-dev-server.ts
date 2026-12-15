import { analytics, origin } from '../../index';
import { logger } from '../../utils/logger';
import { dev } from '../dev/dev';

interface DevArgs {
  dir?: string;
  root?: string;
  tools?: string;
  env?: string;
  inspect?: string | boolean;
  inspectBrk?: string | boolean;
  customArgs?: string;
  https?: boolean;
  requestContextPresets?: string;
  debug: boolean;
  factory?: boolean;
}

export const startDevServer = async (args: DevArgs) => {
  analytics.trackCommand({
    command: args.factory ? 'factory dev' : 'dev',
    origin,
  });

  dev({
    dir: args?.dir,
    root: args?.root,
    tools: args?.tools ? args.tools.split(',') : [],
    env: args?.env,
    inspect: args?.inspectBrk ? false : args?.inspect,
    inspectBrk: args?.inspectBrk,
    customArgs: args?.customArgs ? args.customArgs.split(',') : [],
    https: args?.https,
    requestContextPresets: args?.requestContextPresets,
    debug: args.debug,
    factory: args.factory,
  }).catch(err => {
    logger.error(err.message);
  });
};
