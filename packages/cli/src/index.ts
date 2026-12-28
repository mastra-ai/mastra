#! /usr/bin/env node
import { coreFeatures } from '@mastra/core/features';
import { Command } from 'commander';
import pc from 'picocolors';
import type { PackageJson } from 'type-fest';

import pkgJson from '../package.json';
import type { CLI_ORIGIN } from './analytics/index';
import { PosthogAnalytics, setAnalytics } from './analytics/index';
import { registerAgentsCommand } from './commands/agents/agents.js';
import { collect, registerApiCommand } from './commands/api/index';

import { registerBrowsersCommand } from './commands/browsers/browsers.js';

import { configureCreateCommand } from './commands/create/create';
import { registerDatasetsCommand } from './commands/datasets/datasets.js';
import { registerEnvDbCommands } from './commands/db/index.js';
import { registerEnvCommands } from './commands/env/index.js';
import { registerFilesystemsCommand } from './commands/filesystems/filesystems.js';
import { registerGatewayCommand } from './commands/gateway/gateway.js';
import { COMPONENTS, LLMProvider } from './commands/init/utils';
import { registerKnowledgeCommand } from './commands/knowledge/knowledge.js';
import { registerMemoryCommand } from './commands/memory/memory.js';
import { defineProjectRenameCommand } from './commands/project/rename.js';
import { registerProjectsCommand } from './commands/projects/projects.js';
import { registerSandboxesCommand } from './commands/sandboxes/sandboxes.js';

import { configureTraceImportCommand } from './commands/traces/import/command.js';
import { lazyAction, parseComponents, parseLlmProvider, parseMcp } from './commands/utils';

const mastraPkg = pkgJson as PackageJson;
export const version = mastraPkg.version;

export const analytics = new PosthogAnalytics({
  apiKey: 'phc_SBLpZVAB6jmHOct9CABq3PF0Yn5FU3G2FgT4xUr2XrT',
  host: 'https://us.posthog.com',
  version: version!,
});

setAnalytics(analytics);

const program = new Command();

export const origin = process.env.MASTRA_ANALYTICS_ORIGIN as CLI_ORIGIN;

program
  .name('mastra')
  .version(`${version}`, '-v, --version')
  .addHelpText(
    'before',
    `
${pc.bold(pc.cyan('Mastra'))} is a typescript framework for building AI applications, agents, and workflows.
`,
  )
  .action(() => {
    program.help();
  });

program
  .command('workstation')
  .description('Open Mastra Workstation, a full-screen terminal workspace for Mastra Platform projects')
  .option('--project <id>', 'Project to show first (defaults to the first listed)')
  .option('--resource-id <id>', 'Signed-in user ID (defaults to the CLI login)')
  .option('--api-url <url>', 'Platform API URL (defaults to MASTRA_PLATFORM_API_URL)')
  .option(
    '--nvim-config [dir]',
    "Run your own Neovim config in sandbox editors instead of the Workstation's (defaults to ~/.config/nvim; or set MASTRA_WORKSTATION_NVIM_CONFIG)",
  )
  .action(lazyAction(() => import('./commands/studio/workstation.js').then(m => m.workstationAction)));

configureCreateCommand(program.command('create')).action(
  lazyAction(() => import('./commands/actions/create-project').then(m => m.createProject)),
);

program
  .command('init')
  .description('Initialize Mastra in your project')
  .option('--default', 'Quick start with defaults (src, OpenAI, examples)')
  .option('-d, --dir <directory>', 'Directory for Mastra files to (defaults to src/)')
  .option(
    '-c, --components <components>',
    `Comma-separated list of components (${COMPONENTS.join(', ')})`,
    parseComponents,
  )
  .option('-l, --llm <model-provider>', `Default model provider (${LLMProvider.join(', ')})`, parseLlmProvider)
  .option('-k, --llm-api-key <api-key>', 'API key for the model provider')
  .option('-e, --example', 'Include example code')
  .option('-n, --no-example', 'Do not include example code')
  .option(
    '-m, --mcp <editor>',
    'MCP Server for code editor (cursor, cursor-global, windsurf, vscode, antigravity)',
    parseMcp,
  )
  .option('--observability', 'Enable Mastra Observability (writes MASTRA_PLATFORM_ACCESS_TOKEN placeholder to .env)')
  .option('--no-observability', 'Do not enable Mastra Observability')
  .option(
    '--observability-project <name>',
    'Existing platform project name/slug to attach Observability to, or a name to create. Skips the interactive picker.',
  )
  .action(lazyAction(() => import('./commands/actions/init-project').then(m => m.initProject)));

registerApiCommand(program);

registerAgentsCommand(program);
registerProjectsCommand(program);
registerMemoryCommand(program);
registerKnowledgeCommand(program);
registerFilesystemsCommand(program);
registerSandboxesCommand(program);
registerBrowsersCommand(program);
registerGatewayCommand(program);
registerDatasetsCommand(program);

const tracesCommand = program.command('traces').description('Manage observability traces');
const traceImportCommand = tracesCommand.command('import');
configureTraceImportCommand(traceImportCommand);
traceImportCommand.action(
  lazyAction(() => import('./commands/traces/import/action.js').then(m => m.traceImportAction)),
);

program
  .command('lint')
  .description('Lint your Mastra project')
  .option('-d, --dir <path>', 'Path to your Mastra folder')
  .option('-r, --root <path>', 'Path to your root folder')
  .option('-t, --tools <toolsDirs>', 'Comma-separated list of paths to tool files to include')
  .option('--preflight', 'Also run bundle preflight checks (builds if needed)')
  .option('--skip-build', 'Skip build, reuse existing .mastra/output (requires --preflight)')
  .option('--env-file <file>', 'Env file for preflight validation (requires --preflight)')
  .option('--strict', 'Treat warnings as errors')
  .option('--json', 'Emit machine-readable JSON output')
  .option('--debug', 'Enable debug logs', false)
  .action(lazyAction(() => import('./commands/actions/lint-project').then(m => m.lintProject)));

program
  .command('dev')
  .description('Start mastra server')
  .option('-d, --dir <dir>', 'Path to your mastra folder')
  .option('-r, --root <root>', 'Path to your root folder')
  .option('-t, --tools <toolsDirs>', 'Comma-separated list of paths to tool files to include')
  .option('-e, --env <env>', 'Custom env file to include in the dev server')
  .option(
    '-i, --inspect [host:port]',
    'Start the dev server in inspect mode (optional: [host:]port, e.g., 0.0.0.0:9229)',
  )
  .option(
    '-b, --inspect-brk [host:port]',
    'Start the dev server in inspect mode and break at the beginning of the script (optional: [host:]port)',
  )
  .option(
    '-c, --custom-args <args>',
    'Comma-separated list of custom arguments to pass to the dev server. IE: --experimental-transform-types',
  )
  .option('-s, --https', 'Enable local HTTPS')
  .option('--request-context-presets <file>', 'Path to request context presets JSON file')
  .option('--debug', 'Enable debug logs', false)
  .action(lazyAction(() => import('./commands/actions/start-dev-server').then(m => m.startDevServer)));

const factoryCommand = program.command('factory').description('Manage Mastra Factory');

factoryCommand
  .command('dev')
  .description('Start mastra server')
  .option('-d, --dir <dir>', 'Path to your mastra folder')
  .option('-r, --root <root>', 'Path to your root folder')
  .option('-t, --tools <toolsDirs>', 'Comma-separated list of paths to tool files to include')
  .option('-e, --env <env>', 'Custom env file to include in the dev server')
  .option(
    '-i, --inspect [host:port]',
    'Start the dev server in inspect mode (optional: [host:]port, e.g., 0.0.0.0:9229)',
  )
  .option(
    '-b, --inspect-brk [host:port]',
    'Start the dev server in inspect mode and break at the beginning of the script (optional: [host:]port)',
  )
  .option(
    '-c, --custom-args <args>',
    'Comma-separated list of custom arguments to pass to the dev server. IE: --experimental-transform-types',
  )
  .option('-s, --https', 'Enable local HTTPS')
  .option('--request-context-presets <file>', 'Path to request context presets JSON file')
  .option('--debug', 'Enable debug logs', false)
  .action(
    lazyAction(() =>
      import('./commands/actions/start-dev-server').then(
        m => (args: Parameters<typeof m.startDevServer>[0]) => m.startDevServer({ ...args, factory: true }),
      ),
    ),
  );

program
  .command('build')
  .description('Build your Mastra project')
  .option('-d, --dir <path>', 'Path to your Mastra Folder')
  .option('-r, --root <path>', 'Path to your root folder')
  .option('-t, --tools <toolsDirs>', 'Comma-separated list of paths to tool files to include')
  .option('-s, --studio', 'Bundle the studio UI with the build')
  .option('-f, --force', 'Build even if a `mastra dev` server is running in this directory')
  .option('--debug', 'Enable debug logs', false)
  .action(lazyAction(() => import('./commands/actions/build-project').then(m => m.buildProject)));

const experimentCommand = program.command('experiment').description('Build Mastra experiment artifacts');

experimentCommand
  .command('build')
  .description('Build a standalone experiment worker artifact')
  .option('-d, --dir <path>', 'Path to your Mastra folder')
  .option('-r, --root <path>', 'Path to your root folder')
  .option('-o, --output-dir <path>', 'Output directory for the experiment worker (default: .mastra/experiment-worker)')
  .option('--debug', 'Enable debug logs', false)
  .action(async (opts: { dir?: string; root?: string; outputDir?: string; debug: boolean }) => {
    const { buildExperimentWorker } = await import('./commands/experiment/build');
    return buildExperimentWorker(opts);
  });

const workerCommand = program.command('worker').description('Build and run standalone Mastra worker bundles');

workerCommand
  .command('build')
  .description('Bundle a worker artifact (defaults to .mastra/output/index.mjs)')
  .option('-d, --dir <path>', 'Path to your Mastra folder')
  .option('-r, --root <path>', 'Path to your root folder')
  .option('-t, --tools <toolsDirs>', 'Comma-separated list of paths to tool files to include')
  .option(
    '-o, --output-dir <path>',
    'Output directory for the worker bundle. Defaults to .mastra/output (overwrites the server bundle if both are built in the same project — fine for split deploys). Pass a different path (relative or absolute) to redirect the worker bundle and leave the server bundle alone.',
  )
  .option('--debug', 'Enable debug logs', false)
  .action(async (opts: { dir?: string; root?: string; tools?: string; outputDir?: string; debug: boolean }) => {
    const { buildWorker } = await import('./commands/worker/build');
    return buildWorker(opts);
  });

workerCommand
  .command('start [name]')
  .description(
    'Start the built worker (defaults to .mastra/output/index.mjs). [name] sets MASTRA_WORKERS for the spawned process.',
  )
  .option('-d, --dir <path>', 'Path to your built worker output directory (default: .mastra/output)')
  .option('-e, --env <env>', 'Custom env file to load')
  .action(async (name: string | undefined, opts: { dir?: string; env?: string }) => {
    const { startWorker } = await import('./commands/worker/start');
    return startWorker({ name, ...opts });
  });

workerCommand
  .command('dev [name]')
  .description('Build and start a worker in one step. [name] sets MASTRA_WORKERS for the spawned process.')
  .option('-d, --dir <path>', 'Path to your Mastra folder')
  .option('-r, --root <path>', 'Path to your root folder')
  .option('-t, --tools <toolsDirs>', 'Comma-separated list of paths to tool files to include')
  .option(
    '-o, --output-dir <path>',
    'Output directory for the worker bundle. Defaults to .mastra/output. Pass a different path to keep server and worker bundles side by side.',
  )
  .option('-e, --env <env>', 'Custom env file to load')
  .option('--debug', 'Enable debug logs', false)
  .action(
    async (
      name: string | undefined,
      opts: { dir?: string; root?: string; tools?: string; outputDir?: string; env?: string; debug: boolean },
    ) => {
      const { devWorker } = await import('./commands/worker/dev');
      return devWorker({ name, ...opts });
    },
  );

program
  .command('start')
  .description('Start your built Mastra application')
  .option('-d, --dir <path>', 'Path to your built Mastra output directory (default: .mastra/output)')
  .option('-e, --env <env>', 'Custom env file to include in the start')
  .option(
    '-c, --custom-args <args>',
    'Comma-separated list of custom arguments to pass to the Node.js process. IE: --require=newrelic',
  )
  .action(lazyAction(() => import('./commands/actions/start-project').then(m => m.startProject)));

// ---- Unified deploy command (new entry point) ----

program
  .command('deploy [dir]')
  .description('Deploy your Mastra application to an environment')
  .option('--env <name>', 'Target environment (default: production)', 'production')
  .option('--org <id>', 'Organization ID')
  .option('--project <id>', 'Project ID, slug, or name (creates new project if not found)')
  .option('-y, --yes', 'Auto-accept defaults without confirmation')
  .option('-c, --config <file>', 'Project config file path (default: .mastra-project.json)')
  .option('--env-file <file>', 'Env file to deploy (for example: .env.production)')
  .option('--skip-build', 'Skip the build step and use existing .mastra/output')
  .option('--skip-preflight', 'Skip the pre-deploy build/env validation')
  .option('--region <region>', 'Region for new environments (e.g., us, eu)')
  .option(
    '--workers <mode>',
    'Where background workers run; only applies when the build enables workers (e.g. backgroundTasks). "dedicated": a separate workers service, requires REDIS_URL (errors without it). "in-process": inside the API server container; spins down an existing workers service. When omitted: in-process if REDIS_URL is missing; otherwise dedicated if the environment already has a workers service or with --yes/headless (MASTRA_API_TOKEN), else prompts.',
  )
  .option('--debug', 'Enable debug logs', false)
  .action(lazyAction(() => import('./commands/deploy/index.js').then(m => m.unifiedDeployAction)));

// ---- Studio commands ----

const studioCommand = program
  .command('studio')
  .description('Manage Mastra Studio')
  .option('-p, --port <port>', 'Port to run the studio on (default: 3000)')
  .option('-e, --env <env>', 'Custom env file to include in the studio')
  .option('-h, --server-host <serverHost>', 'Host of the Mastra API server (default: localhost)')
  .option('-s, --server-port <serverPort>', 'Port of the Mastra API server (default: 4111)')
  .option('-x, --server-protocol <serverProtocol>', 'Protocol of the Mastra API server (default: http)')
  .option('--server-api-prefix <serverApiPrefix>', 'API route prefix of the Mastra server (default: /api)')
  .option('--request-context-presets <file>', 'Path to request context presets JSON file')
  .action(lazyAction(() => import('./commands/actions/start-studio').then(m => m.startStudio)));

const deployCommand = studioCommand
  .command('deploy [dir]')
  .description('Deploy studio')
  .option('--org <id>', 'Organization ID')
  .option('--project <id>', 'Project ID, slug, or name (creates new project if not found)')
  .option('-y, --yes', 'Auto-accept defaults without confirmation')
  .option('-c, --config <file>', 'Project config file path (default: .mastra-project.json)')
  .option('--env-file <file>', 'Env file to deploy (for example: .env.production)')
  .option('--skip-build', 'Skip the build step and use existing .mastra/output')
  .option('--skip-preflight', 'Skip the pre-deploy build/env validation')
  .option('--debug', 'Enable debug logs', false)
  .action(lazyAction(() => import('./commands/studio/deploy').then(m => m.deployAction)));

deployCommand
  .command('list')
  .description('List deployed studios')
  .action(lazyAction(() => import('./commands/studio/deploy-list').then(m => m.deploysAction)));

deployCommand
  .command('status <deploy-id>')
  .description('Show deploy status')
  .option('-w, --watch', 'Watch for status changes')
  .action(lazyAction(() => import('./commands/studio/deploy-status').then(m => m.statusAction)));

deployCommand
  .command('logs <deploy-id>')
  .description('Show deploy logs')
  .option('-f, --follow', 'Stream logs in real time')
  .option('--tail <n>', 'Number of recent log lines')
  .action(lazyAction(() => import('./commands/studio/deploy-logs').then(m => m.logsAction)));

if (coreFeatures.has('deploy-diagnosis')) {
  deployCommand
    .command('diagnosis [deploy-id]')
    .alias('suggestions')
    .description('Diagnose a failed deploy and show fix suggestions')
    .action(lazyAction(() => import('./commands/studio/deploy-suggestions').then(m => m.suggestionsAction)));
}

const studioProjects = studioCommand
  .command('projects')
  .description('Manage studio projects')
  .action(lazyAction(() => import('./commands/studio/projects').then(m => m.listProjectsAction)));

studioProjects
  .command('create')
  .description('Create a new project')
  .action(lazyAction(() => import('./commands/studio/projects').then(m => m.createProjectAction)));

const projectCommand = program.command('project').description('Manage your Mastra platform project');

defineProjectRenameCommand(projectCommand).action(
  lazyAction(() => import('./commands/project/rename.js').then(m => m.projectRenameAction)),
);

program
  .command('migrate')
  .description('Run database migrations to update storage schema')
  .option('-d, --dir <path>', 'Path to your Mastra folder')
  .option('-r, --root <path>', 'Path to your root folder')
  .option('-e, --env <env>', 'Custom env file to include')
  .option('--debug', 'Enable debug logs', false)
  .option('-y, --yes', 'Skip confirmation prompt (for CI/automation)')
  .action(lazyAction(() => import('./commands/actions/migrate').then(m => m.migrate)));

const scorersCommand = program.command('scorers').description('Manage scorers for evaluating AI outputs');

scorersCommand
  .command('add [scorer-name]')
  .description('Add a new scorer to your project')
  .option('-d, --dir <path>', 'Path to your Mastra directory (default: auto-detect)')
  .action(lazyAction(() => import('./commands/actions/add-scorer').then(m => m.addScorer)));

scorersCommand
  .command('list')
  .description('List available scorer templates')
  .action(lazyAction(() => import('./commands/actions/list-scorers').then(m => m.listScorers)));

// ---- Connect commands ----

const PROJECT_OPTION_ARGS = ['--project <project>', 'Project name, slug, or ID (default: linked project)'] as const;

const connectCommand = program.command('connect').description('Manage provider integrations for your Mastra project');

connectCommand
  .command('list')
  .description('List available providers and their connection status')
  .option(...PROJECT_OPTION_ARGS)
  .action(lazyAction(() => import('./commands/connect/connect.js').then(m => m.listProvidersAction)));

connectCommand
  .command('add <provider>')
  .description('Connect a provider to the project')
  .option(...PROJECT_OPTION_ARGS)
  .option('-y, --yes', 'Skip confirmation prompts')
  .action(lazyAction(() => import('./commands/connect/connect.js').then(m => m.connectProviderAction)));

connectCommand
  .command('remove <provider>')
  .description('Unlink a provider connection from the project')
  .option(...PROJECT_OPTION_ARGS)
  .option('--connection <id>', 'Remove only the connection with this id')
  .option('--all', "Remove all of the provider's connections")
  .option('-y, --yes', 'Skip confirmation prompts')
  .action(lazyAction(() => import('./commands/connect/connect.js').then(m => m.removeConnectionAction)));

// ---- Auth commands ----

const authCommand = program.command('auth').description('Manage authentication');

authCommand
  .command('login')
  .description('Log in to Mastra')
  .action(lazyAction(() => import('./commands/auth/login').then(m => m.loginAction)));

authCommand
  .command('logout')
  .description('Log out and clear credentials')
  .action(lazyAction(() => import('./commands/auth/login').then(m => m.logoutAction)));

authCommand
  .command('whoami')
  .description('Show current user and organization')
  .action(lazyAction(() => import('./commands/auth/whoami').then(m => m.whoamiAction)));

const authOrgs = authCommand
  .command('orgs')
  .description('Manage organizations')
  .action(lazyAction(() => import('./commands/auth/orgs').then(m => m.listOrgsAction)));

authOrgs
  .command('switch')
  .description('Switch current organization')
  .action(lazyAction(() => import('./commands/auth/orgs').then(m => m.switchOrgAction)));

const authTokens = authCommand
  .command('tokens')
  .description('Manage API tokens')
  .action(lazyAction(() => import('./commands/auth/tokens').then(m => m.listTokensAction)));

authTokens
  .command('create <name>')
  .description('Create a new API token')
  .option('--permission <permission>', 'grant a permission, e.g. databases:write (repeatable)', collect, [])
  .action(lazyAction(() => import('./commands/auth/tokens').then(m => m.createTokenAction)));

authTokens
  .command('revoke <token-id>')
  .description('Revoke an API token')
  .action(lazyAction(() => import('./commands/auth/tokens').then(m => m.revokeTokenAction)));

// ---- Environment commands ----

const envCommand = registerEnvCommands(program);

// Databases: mastra env db ...
registerEnvDbCommands(envCommand);

if (coreFeatures.has('deploy-diagnosis')) {
  envCommand
    .command('diagnosis [deploy-id]')
    .alias('suggestions')
    .description('Diagnose a failed environment deploy and show fix suggestions')
    .option('--project <project>', 'Project name, slug, or ID (default: linked project)')
    .option('--environment <name>', 'Environment name, slug, or ID (default: only env, or required when >1)')
    .action(lazyAction(() => import('./commands/env/deploy-suggestions.js').then(m => m.envSuggestionsAction)));
}

// ---- Server commands ----

const serverCommand = program.command('server').description('Manage Mastra Server deployments');

const serverDeployCommand = serverCommand
  .command('deploy [dir]')
  .description('Deploy to Mastra Server')
  .option('--org <id>', 'Organization ID')
  .option('--project <id>', 'Project ID, slug, or name (creates new project if not found)')
  .option('-y, --yes', 'Auto-accept defaults without confirmation')
  .option('-c, --config <file>', 'Project config file path (default: .mastra-project.json)')
  .option('--env-file <file>', 'Env file to deploy (for example: .env.production)')
  .option('--skip-build', 'Skip the build step and deploy the existing .mastra/output directory')
  .option('--skip-preflight', 'Skip the pre-deploy build/env validation')
  .option('--debug', 'Enable debug logs', false)
  .action(lazyAction(() => import('./commands/server/deploy').then(m => m.serverDeployAction)));

if (coreFeatures.has('deploy-diagnosis')) {
  serverDeployCommand
    .command('diagnosis [deploy-id]')
    .alias('suggestions')
    .description('Diagnose a failed deploy and show fix suggestions')
    .option('--org <id>', 'Organization ID')
    .action(lazyAction(() => import('./commands/server/deploy-suggestions').then(m => m.serverSuggestionsAction)));
}

serverCommand
  .command('pause')
  .description('Pause the linked Mastra Server project instance')
  .option('--org <id>', 'Organization ID')
  .option('--project <id>', 'Project ID or slug (takes precedence over MASTRA_PROJECT_ID and the linked project)')
  .option('-c, --config <file>', 'Project config file path (default: .mastra-project.json)')
  .action(lazyAction(() => import('./commands/server/lifecycle').then(m => m.serverPauseAction)));

serverCommand
  .command('restart')
  .description('Restart the linked Mastra Server project instance')
  .option('--org <id>', 'Organization ID')
  .option('--project <id>', 'Project ID or slug (takes precedence over MASTRA_PROJECT_ID and the linked project)')
  .option('-c, --config <file>', 'Project config file path (default: .mastra-project.json)')
  .action(lazyAction(() => import('./commands/server/lifecycle').then(m => m.serverRestartAction)));

const serverEnvCommand = serverCommand.command('env').description('Manage server environment variables');

serverEnvCommand
  .command('list')
  .description('List environment variables for the linked project')
  .option('-c, --config <file>', 'Project config file path (default: .mastra-project.json)')
  .action(lazyAction(() => import('./commands/server/env').then(m => m.envListAction)));

serverEnvCommand
  .command('set <key> <value>')
  .description('Set an environment variable')
  .option('-c, --config <file>', 'Project config file path (default: .mastra-project.json)')
  .action(lazyAction(() => import('./commands/server/env').then(m => m.envSetAction)));

serverEnvCommand
  .command('unset <key>')
  .description('Remove an environment variable')
  .option('-c, --config <file>', 'Project config file path (default: .mastra-project.json)')
  .action(lazyAction(() => import('./commands/server/env').then(m => m.envUnsetAction)));

serverEnvCommand
  .command('import <file>')
  .description('Import environment variables from a .env file')
  .option('-c, --config <file>', 'Project config file path (default: .mastra-project.json)')
  .action(lazyAction(() => import('./commands/server/env').then(m => m.envImportAction)));

serverEnvCommand
  .command('pull [file]')
  .description(
    'Pull project-level environment variables into a local .env file (default: .env) — use `mastra env vars pull` to include environment-scoped vars',
  )
  .option('-c, --config <file>', 'Project config file path (default: .mastra-project.json)')
  .option('--project <id>', 'Project ID or slug (takes precedence over MASTRA_PROJECT_ID and the linked project)')
  .action(lazyAction(() => import('./commands/server/env').then(m => m.envPullAction)));

await program.parseAsync(process.argv);

export { PosthogAnalytics } from './analytics/index';
export { create } from './commands/create/create';
