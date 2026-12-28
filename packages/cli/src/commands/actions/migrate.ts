import { analytics, origin } from '../../index';
import { migrate as runMigrate } from '../migrate/migrate';

export const migrate = async (args: { dir?: string; root?: string; env?: string; debug?: boolean; yes?: boolean }) => {
  await analytics.trackCommandExecution({
    command: 'mastra migrate',
    args: { ...args },
    execution: async () => {
      await runMigrate({
        dir: args?.dir,
        root: args?.root,
        env: args?.env,
        debug: args?.debug ?? false,
        yes: args?.yes ?? false,
      });
    },
    origin,
  });
};
