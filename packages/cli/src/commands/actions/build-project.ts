import { analytics, origin } from '../../index';
import { build } from '../build/build';

export const buildProject = async (args: {
  dir?: string;
  root?: string;
  tools?: string;
  studio?: boolean;
  force?: boolean;
  debug: boolean;
}) => {
  await analytics.trackCommandExecution({
    command: 'mastra build',
    args,
    execution: async () => {
      await build({
        dir: args?.dir,
        root: args?.root,
        tools: args?.tools ? args.tools.split(',') : [],
        studio: args?.studio,
        force: args?.force,
        debug: args.debug,
      });
    },
    origin,
  });
};
