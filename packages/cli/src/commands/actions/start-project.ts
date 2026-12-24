import { analytics, origin } from '../../index';
import { start } from '../start';

export const startProject = async (args: { dir?: string; env?: string; customArgs?: string }) => {
  await analytics.trackCommandExecution({
    command: 'start',
    args: { dir: args.dir, env: args.env },
    execution: async () => {
      await start({
        dir: args.dir,
        env: args.env,
        customArgs: args.customArgs ? args.customArgs.split(',') : [],
      });
    },
    origin,
  });
};
