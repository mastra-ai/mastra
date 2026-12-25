import type { Command } from 'commander';
import pc from 'picocolors';
import { confirmDelete, options, organizationClient, platformCommand, print, table } from '../platform/shared.js';
import { wrapAction } from '../utils.js';

export function registerProjectsCommand(program: Command) {
  const projects = platformCommand(program, 'projects', "Manage the organization's projects on Mastra Platform", {
    project: false,
  });

  projects
    .command('list')
    .description('List projects in the organization')
    .action(
      wrapAction(async (_opts, command: Command) => {
        const opts = options(command);
        const list = await (await organizationClient(opts)).projects.list();
        print(opts, list, () => table(list, ['id', 'slug', 'name']));
      }),
    );

  projects
    .command('create [name]')
    .description('Create a project by name, or from a YAML or JSON config')
    .option('--region <region>', 'Region to run the project in')
    .option('--config <file>', 'Project definition in YAML or JSON')
    .option('--validate-only', 'Validate the config without starting setup')
    .option('--no-open', 'Print the setup link without opening a browser')
    .action(
      wrapAction(async (name: string | undefined, _opts, command: Command) => {
        const opts = options<{ region?: string; config?: string; validateOnly?: boolean; open?: boolean }>(command);
        if (opts.config) {
          if (name !== undefined || opts.region) throw new Error('Set the name and region in the project config.');
          const { startProjectSetup } = await import('./setup.js');
          return startProjectSetup(opts.config, opts);
        }
        if (opts.validateOnly || opts.open === false)
          throw new Error('--validate-only and --no-open need --config <file>.');
        if (!name) throw new Error('Pass a project name or --config <file>.');
        const platform = await organizationClient(opts);
        const project = await platform.projects.create({ name, ...(opts.region ? { region: opts.region } : {}) });
        print(opts, project, () =>
          [
            `${pc.green('Created project')} ${project.name} (${project.id})`,
            '',
            `  Use it in this shell: export MASTRA_PROJECT_ID=${project.id}`,
          ].join('\n'),
        );
      }),
    );

  projects
    .command('delete <project>')
    .description('Delete a project, by ID or slug, and everything in it')
    .option('-y, --yes', 'Skip confirmation')
    .action(
      wrapAction(async (wanted: string, _opts, command: Command) => {
        const opts = options<{ yes?: boolean }>(command);
        const platform = await organizationClient(opts);
        const project = (await platform.projects.list()).find(p => p.id === wanted || p.slug === wanted);
        if (!project) throw new Error(`Project not found: ${wanted}`);
        if (!(await confirmDelete(opts, `project ${project.slug} and everything in it`))) return;
        await platform.projects.delete(project.id);
        print(
          opts,
          { id: project.id, deleted: true },
          () => `${pc.green('Deleted project')} ${project.slug} (${project.id})`,
        );
      }),
    );

  return projects;
}
