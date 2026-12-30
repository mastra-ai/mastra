import type { Command } from 'commander';
import pc from 'picocolors';
import { confirmDelete, options, platformCommand, print, projectClient, provision, table } from '../platform/shared.js';
import { lazyAction, wrapAction } from '../utils.js';

export function registerKnowledgeCommand(program: Command) {
  const knowledge = platformCommand(program, 'knowledge', 'Provision hosted Knowledge instances on Mastra Platform');

  knowledge
    .command('list')
    .description('List Knowledge instances')
    .action(
      wrapAction(async (_opts, command: Command) => {
        const opts = options(command);
        const list = await (await projectClient(opts)).knowledgeInstances.list();
        print(opts, list, () => table(list, ['id', 'status', 'region']));
      }),
    );

  knowledge
    .command('create')
    .description('Provision a Knowledge instance')
    .option('--no-wait', 'Return without waiting for it to be ready')
    .action(
      wrapAction(async (_opts, command: Command) => {
        const opts = options(command);
        const platform = await projectClient(opts);
        const instance = await provision(
          opts,
          'Knowledge instance',
          () => platform.knowledgeInstances.create(),
          id => platform.knowledgeInstances.waitUntilReady(id),
        );
        print(opts, instance, () =>
          [
            `${pc.green('Knowledge instance')} ${instance.id} is ${instance.status}`,
            '',
            `  Use it: MASTRA_KNOWLEDGE_INSTANCE_ID=${instance.id}`,
          ].join('\n'),
        );
      }),
    );

  knowledge
    .command('delete <instanceId>')
    .description('Delete a Knowledge instance and the data stored in it')
    .option('-y, --yes', 'Skip confirmation')
    .action(
      wrapAction(async (instanceId: string, _opts, command: Command) => {
        const opts = options<{ yes?: boolean }>(command);
        const platform = await projectClient(opts);
        if (!(await confirmDelete(opts, `Knowledge instance ${instanceId} and the data stored in it`))) return;
        await platform.knowledgeInstances.delete(instanceId);
        print(opts, { id: instanceId, deleted: true }, () => `${pc.green('Deleted Knowledge instance')} ${instanceId}`);
      }),
    );

  knowledge
    .command('scopes')
    .description('Manage the scopes and property schemas an app declares in code')
    .command('apply')
    .description("Preview an app's scopes and property schemas, then apply them after you confirm")
    .option('--app <name>', "The app's name on the instance. Its set replaces what this app applied before")
    .option('--instance <id>', 'Knowledge instance ID (defaults to MASTRA_KNOWLEDGE_INSTANCE_ID)')
    .option('--file <path>', 'Module that exports `knowledge` (defaults to knowledge.scopes.ts)')
    .option('--generate <path>', 'Save the definitions to a file and stop. Needs no API key')
    .option('--artifact <path>', 'Apply a file saved by --generate, without running the module')
    .option('--rollback', 'With --artifact: apply only the changes that narrow access')
    .option('-y, --yes', 'Skip confirmation')
    .action(lazyAction(() => import('./scopes-apply.js').then(module => module.applyScopes)));

  return knowledge;
}
