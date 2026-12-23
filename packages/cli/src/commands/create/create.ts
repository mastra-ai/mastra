import fsSync from 'node:fs';
import path from 'node:path';
import * as p from '@clack/prompts';
import color from 'picocolors';
import type { PosthogAnalytics } from '../../analytics/index';
import { getAnalytics } from '../../analytics/index';
import { cloneTemplate, installDependencies } from '../../utils/clone-template';
import { parseTemplateInput, toRepositoryUrl } from '../../utils/github-template-source';
import type { GitHubTemplateSource } from '../../utils/github-template-source';
import { findTemplateByName, loadTemplates, selectTemplate } from '../../utils/template-utils';
import type { Template } from '../../utils/template-utils';
import { getToken, LoginCancelledError } from '../auth/credentials.js';
import type { LoginSource } from '../auth/credentials.js';
import { OrgSelectionCancelledError, resolveCurrentOrg } from '../auth/orgs.js';
import {
  createGatewayApiKey,
  creditsPageUrl,
  GATEWAY_API_KEY_ENV,
  getGatewayCredits,
  revokeGatewayApiKey,
} from '../gateway/api.js';
import { formatCredits, offerGatewayCredits } from '../gateway/credits.js';
import { provisionObservabilityProject } from '../init/observability-provision';
import { installMastraSkills } from '../init/skills-install';
import { writeObservabilityEnv } from '../init/utils.js';
import { getPackageManager, gitInit, isGitInitialized } from '../utils.js';
import { detectCodingAgentSkills } from './coding-agents';
import type { AgentResult } from './coding-agents';
import {
  CREATE_LLM_PROVIDERS,
  configureCreateCommand,
  getCreateMode,
  normalizeCreateCommandOptions,
  parseCreateLLMProvider,
  parseCreateTimeout,
  selectMatchingDistTag,
  validateCreateOptionConflicts,
  validateProjectName,
} from './command';
import type { CreateCommandOptions, CreateLLMProvider, CreateMode, NormalizedCreateOptions } from './command';
import { adaptDefaultTemplate, writeManagedApiKey } from './provider-adapter';
import {
  cleanupOwnedStagingDirectory,
  createOwnedStagingDirectory,
  publishStagedProject,
  writeAgentsMd,
  writeEmptyScaffold,
  writePreviewRegistryConfig,
} from './utils';

export {
  CREATE_LLM_PROVIDERS,
  configureCreateCommand,
  getCreateMode,
  normalizeCreateCommandOptions,
  parseCreateLLMProvider,
  parseCreateTimeout,
  selectMatchingDistTag,
  validateCreateOptionConflicts,
  validateProjectName,
};
export type { CreateCommandOptions, CreateLLMProvider, CreateMode, NormalizedCreateOptions };

const DEFAULT_TEMPLATE: Template = {
  githubUrl: 'https://github.com/mastra-ai/template-agent-harness',
  title: 'Agent Harness',
  slug: 'template-agent-harness',
  agents: ['agent'],
  mcp: [],
  tools: [],
  networks: [],
  workflows: [],
};

export class CreateCancelledError extends Error {
  constructor() {
    super('Operation cancelled');
    this.name = 'CreateCancelledError';
  }
}

export function isCreateCancelledError(error: unknown): error is CreateCancelledError {
  return error instanceof CreateCancelledError;
}

export function getCreateCommandAnalyticsArgs(args: CreateCommandOptions) {
  return {
    mode: args.empty ? 'empty' : args.template !== undefined ? 'template' : 'managed',
    skills: args.skills,
    git: args.git,
  };
}

export interface CreateOptions {
  projectName?: string;
  empty?: boolean;
  llmProvider?: CreateLLMProvider;
  llmApiKey?: string;
  skills?: boolean;
  git?: boolean;
  template?: string | boolean;
  timeout?: number;
  analytics?: PosthogAnalytics;
  resolveVersionTag?: () => Promise<string | undefined>;
  install?: boolean;
  loginSource?: LoginSource;
}

/** The Gateway key and credits, set up during the shared Mastra sign-in. */
type GatewaySetupResult =
  /** `remaining` is undefined when the balance couldn't be read. */
  | {
      status: 'ready';
      apiKey: string;
      /** Set for organization keys, so a key the project never got can be revoked. */
      keyId?: string;
      orgName: string;
      creditsUrl: string;
      remaining?: number;
      unlimited?: boolean;
      openedDashboard?: boolean;
    }
  | { status: 'failed'; error: unknown };

type PlatformSetupResult =
  | { status: 'ready'; token: string; org: { orgId: string; orgName: string }; gateway?: GatewaySetupResult }
  | { status: 'cancelled' }
  | { status: 'failed'; error: unknown };

function cancelCreate(): never {
  p.cancel('Operation cancelled');
  throw new CreateCancelledError();
}

async function runCreatePrompt<T>(prompt: (signal: AbortSignal) => Promise<T | typeof p.CANCEL_SYMBOL>): Promise<T> {
  const controller = new AbortController();
  let rejectCancellation: (error: CreateCancelledError) => void = () => {};
  let cancellationAnnounced = false;
  const announceCancellation = () => {
    if (cancellationAnnounced) return;
    cancellationAnnounced = true;
    p.cancel('Operation cancelled');
  };
  const cancellation = new Promise<never>((_resolve, reject) => {
    rejectCancellation = reject;
  });
  const abort = () => {
    controller.abort();
    announceCancellation();
    rejectCancellation(new CreateCancelledError());
  };
  process.once('SIGINT', abort);

  try {
    const value = await Promise.race([prompt(controller.signal), cancellation]);
    if (p.isCancel(value)) {
      announceCancellation();
      throw new CreateCancelledError();
    }
    return value;
  } finally {
    process.removeListener('SIGINT', abort);
  }
}

async function promptForProjectName(): Promise<string> {
  return runCreatePrompt(signal =>
    p.text({
      message: 'What do you want to name your project?',
      placeholder: 'my-mastra-app',
      signal,
      validate: value => {
        if (!value || value.length === 0) return `Project name can't be empty`;
        if (fsSync.existsSync(value)) {
          return `A directory named "${value}" already exists. Please choose a different name.`;
        }
      },
    }),
  );
}

async function promptForProvider(): Promise<CreateLLMProvider> {
  return runCreatePrompt(signal =>
    p.select({
      message: 'Select a default model provider:',
      options: [...CREATE_LLM_PROVIDERS],
      signal,
      showInstructions: false,
    }),
  );
}

async function promptForObservabilityOptIn(): Promise<boolean> {
  const choice = await p.select({
    message: `Enable Mastra platform observability? (opens auth flow)`,
    options: [
      { value: 'yes', label: 'Yes' },
      { value: 'no', label: 'No' },
    ],
    initialValue: 'yes',
    showInstructions: false,
  });

  if (p.isCancel(choice)) {
    p.log.info('Skipping Mastra platform setup.');
    return false;
  }

  return choice === 'yes';
}

async function promptForApiKey(provider: CreateLLMProvider): Promise<string | undefined> {
  const providerName = CREATE_LLM_PROVIDERS.find(option => option.value === provider)?.label ?? provider;
  const choice = await runCreatePrompt(signal =>
    p.select({
      message: `Enter your ${providerName} API key?`,
      options: [
        { value: 'skip', label: 'Skip for now', hint: 'default' },
        { value: 'enter', label: 'Enter API key' },
      ],
      initialValue: 'skip',
      showInstructions: false,
      signal,
    }),
  );

  if (choice === 'skip') return undefined;

  return runCreatePrompt(signal =>
    p.password({
      message: 'Enter your API key:',
      mask: '*',
      clearOnError: true,
      validate: value => {
        if (!value) return `API key can't be empty`;
      },
      signal,
    }),
  );
}

function normalizeDirectCreateOptions(args: CreateOptions): NormalizedCreateOptions {
  return {
    projectName: args.projectName,
    empty: args.empty ?? false,
    llmProvider: args.llmProvider,
    llmApiKey: args.llmApiKey,
    skills: args.skills ?? true,
    git: args.git ?? true,
    template: args.template,
    timeout: args.timeout ?? 60_000,
    install: args.install ?? true,
  };
}

export async function runCreateCommand(
  projectName: string | undefined,
  options: CreateCommandOptions,
  dependencies: Pick<CreateOptions, 'analytics' | 'resolveVersionTag' | 'loginSource'> = {},
): Promise<void> {
  const normalized = normalizeCreateCommandOptions(projectName, options);
  await create({ ...normalized, ...dependencies });
}

export const create = async (args: CreateOptions): Promise<void> => {
  const options = normalizeDirectCreateOptions(args);
  const mode = validateCreateOptionConflicts(options);
  const invocationCwd = process.cwd();

  const rawProjectName = options.projectName ?? (await promptForProjectName());
  const projectName = validateProjectName(rawProjectName);
  const targetPath = path.resolve(invocationCwd, projectName);

  if (fsSync.existsSync(targetPath)) {
    throw new Error(`A file or directory named "${projectName}" already exists. Please choose a different name.`);
  }

  const analytics = args.analytics ?? getAnalytics();
  let llmProvider = options.llmProvider;
  let llmApiKey = options.llmApiKey;
  let providerSelectionMethod: 'cli_args' | 'interactive' | undefined;
  let observabilityEnabled = false;
  let needsGatewayKey = false;
  let platformSetupController: AbortController | undefined;
  let platformSetupPromise: Promise<PlatformSetupResult> | undefined;

  if (mode === 'managed') {
    const providerProvidedByCli = llmProvider !== undefined;
    if (llmProvider) {
      providerSelectionMethod = 'cli_args';
    } else {
      llmProvider = await promptForProvider();
      providerSelectionMethod = 'interactive';
    }

    if (llmApiKey === undefined && !providerProvidedByCli && llmProvider !== 'mastra') {
      llmApiKey = await promptForApiKey(llmProvider);
    }
    // The Gateway key comes from the Mastra sign-in, so nobody has to paste one.
    needsGatewayKey = llmProvider === 'mastra' && llmApiKey === undefined;

    const offerObservability = options.projectName === undefined || options.llmProvider === undefined;
    if (offerObservability) {
      observabilityEnabled = await promptForObservabilityOptIn();
      analytics?.trackEvent('cli_observability_selected', {
        command: 'create',
        enabled: observabilityEnabled,
        answer: observabilityEnabled ? 'yes' : 'no',
        selection_method: 'interactive',
      });
    }
    if (observabilityEnabled || needsGatewayKey) {
      // One sign-in serves both the Gateway key and observability. The template clones meanwhile.
      platformSetupController = new AbortController();
      const signal = platformSetupController.signal;
      platformSetupPromise = (async (): Promise<PlatformSetupResult> => {
        try {
          const token = await getToken(signal, { skipOnInput: true, source: args.loginSource });
          const org = await resolveCurrentOrg(token, { forcePrompt: true, exitOnCancel: false, signal });
          const gateway = needsGatewayKey ? await setUpGateway({ token, org, projectName, signal }) : undefined;
          return { status: 'ready', token, org, gateway };
        } catch (error) {
          if (error instanceof LoginCancelledError || error instanceof OrgSelectionCancelledError) {
            return { status: 'cancelled' };
          }
          return { status: 'failed', error };
        }
      })();
    }
  }

  const selectedTemplate = mode === 'empty' ? undefined : await resolveTemplate(mode, options.template);
  analytics?.trackEvent('cli_create_mode_selected', {
    mode,
    template_slug: mode === 'template' ? selectedTemplate?.slug : undefined,
    skills: options.skills,
    git: options.git,
  });
  if (llmProvider) {
    analytics?.trackEvent('cli_model_provider_selected', {
      provider: llmProvider,
      selection_method: providerSelectionMethod,
    });
  }
  if (selectedTemplate) {
    analytics?.trackEvent('cli_template_used', {
      template_slug: selectedTemplate.slug,
    });
  }

  const versionTag = mode === 'template' ? undefined : ((await args.resolveVersionTag?.()) ?? 'latest');
  const packageManager = getPackageManager();
  const invocationIsGitWorktree = await isGitInitialized({ cwd: invocationCwd });
  const staging = await createOwnedStagingDirectory(invocationCwd, projectName);
  const stagingNotice = `Preparing files in a temporary folder. Your project will appear at ./${projectName} when setup finishes.`;
  // Platform sign-in prompts run alongside the scaffold, so that flow shows the notice once they are done.
  if (!platformSetupPromise) p.log.info(stagingNotice);
  const materializationController = new AbortController();
  let interruptionSignal: 'SIGINT' | 'SIGTERM' | undefined;
  const interrupt = (signal: 'SIGINT' | 'SIGTERM') => {
    interruptionSignal ??= signal;
    materializationController.abort();
    platformSetupController?.abort();
  };
  const handleSigint = () => interrupt('SIGINT');
  const handleSigterm = () => interrupt('SIGTERM');
  process.on('SIGINT', handleSigint);
  process.on('SIGTERM', handleSigterm);

  let selectedApiKeyEnv: string | undefined;
  let selectedApiKeyWritten = false;
  let materializationError: unknown;
  let materializationSettled = false;

  const materializationPromise = (async () => {
    try {
      if (mode === 'empty') {
        await writeEmptyScaffold({
          projectPath: staging.projectPath,
          projectName,
          versionTag: versionTag ?? 'latest',
          packageManager,
        });
        materializationController.signal.throwIfAborted();
      } else {
        const isManaged = mode === 'managed';
        const branch = isManaged && versionTag === 'beta' ? 'beta' : undefined;
        await cloneTemplate({
          template: selectedTemplate!,
          projectName,
          targetDir: staging.rootPath,
          branch,
          signal: materializationController.signal,
          ...(platformSetupPromise ? { silent: true } : {}),
        });

        if (isManaged) {
          const providerConfig = await adaptDefaultTemplate({
            projectPath: staging.projectPath,
            projectName,
            packageManager,
            provider: llmProvider!,
            apiKey: llmApiKey,
            versionTag: versionTag ?? 'latest',
          });
          selectedApiKeyEnv = providerConfig.apiKeyEnv;
          selectedApiKeyWritten = providerConfig.apiKeyWritten;
          if (providerConfig.adaptationFailed) {
            p.log.warn('Some provider setup could not be applied. Review the generated project before running it.');
          }
          materializationController.signal.throwIfAborted();
        }
      }

      await writePreviewRegistryConfig(staging.projectPath);
      await writeAgentsMd(staging.projectPath);

      if (options.install) {
        if (platformSetupPromise) {
          await installDependencies(
            staging.projectPath,
            packageManager,
            options.timeout,
            materializationController.signal,
            true,
          );
        } else {
          await installDependencies(
            staging.projectPath,
            packageManager,
            options.timeout,
            materializationController.signal,
          );
        }
      }
      materializationController.signal.throwIfAborted();
      await publishStagedProject({ projectPath: staging.projectPath, targetPath, projectName });
      materializationSettled = true;
    } catch (error) {
      materializationError = error;
      materializationSettled = true;
      platformSetupController?.abort();
    } finally {
      if (process.cwd() !== invocationCwd) {
        process.chdir(invocationCwd);
      }
      try {
        await cleanupOwnedStagingDirectory(staging.rootPath);
      } catch (cleanupError) {
        console.error(
          `Warning: Failed to clean up staging directory: ${cleanupError instanceof Error ? cleanupError.message : 'Unknown error'}`,
        );
      }
    }
  })();

  let platformSetup: PlatformSetupResult | undefined;
  if (platformSetupPromise) {
    // Wait for the interactive platform setup to finish first, then keep the
    // terminal visibly alive with a spinner while the background scaffold
    // (clone/install) completes — otherwise the CLI looks frozen.
    platformSetup = await platformSetupPromise;
    if (platformSetup.status === 'cancelled' && !interruptionSignal) {
      // A SIGINT also cancels platform setup; in that case the interruption
      // branch below reports the 'cancelled' outcome instead.
      if (observabilityEnabled) {
        analytics?.trackEvent('cli_observability_outcome', { command: 'create', outcome: 'skipped' });
      }
      p.log.info('Skipping Mastra platform setup.');
    }
    if (!materializationSettled) p.log.info(stagingNotice);
    const scaffoldSpinner = p.spinner();
    scaffoldSpinner.start(options.install ? 'Cloning template and installing dependencies...' : 'Cloning template...');
    await materializationPromise;
    if (materializationError || interruptionSignal) {
      scaffoldSpinner.stop('Project setup interrupted.');
    } else {
      scaffoldSpinner.stop(
        options.install
          ? 'Default template cloned and dependencies installed.'
          : 'Default template cloned. Dependency installation was skipped.',
      );
    }
  } else {
    await materializationPromise;
  }
  process.removeListener('SIGINT', handleSigint);
  process.removeListener('SIGTERM', handleSigterm);
  if (interruptionSignal || materializationError) await discardUnusedGatewayKey(platformSetup);

  if (interruptionSignal === 'SIGINT') {
    if (observabilityEnabled) {
      analytics?.trackEvent('cli_observability_outcome', { command: 'create', outcome: 'cancelled' });
    }
    cancelCreate();
  }
  if (interruptionSignal === 'SIGTERM') throw new Error('Operation terminated by SIGTERM');
  if (materializationError) throw materializationError;

  const postSetup = await runPostCreateSetup({
    projectPath: targetPath,
    installSkills: options.skills,
    initializeGit: options.git,
    invocationIsGitWorktree,
  });
  analytics?.trackEvent('cli_create_post_setup', {
    skills_agents: postSetup.skillsAgents,
    skills_outcome: postSetup.skillsOutcome,
    git_outcome: postSetup.gitOutcome,
  });
  const setupSummary = formatPostCreateSetup(postSetup);
  if (postSetup.hasFailure) p.log.warn(setupSummary);
  else p.log.success(setupSummary);

  let gatewaySummary: string | undefined;
  if (needsGatewayKey) {
    gatewaySummary = await finishGatewaySetup({ projectPath: targetPath, platformSetup, analytics });
  }

  let observabilitySummary: string | undefined;
  let platformEnvWritten = false;
  let platformError = observabilityEnabled && platformSetup?.status === 'failed' ? platformSetup.error : undefined;
  if (observabilityEnabled && platformSetup?.status === 'ready') {
    try {
      const result = await provisionObservabilityProject({
        defaultProjectName: projectName,
        mode: 'create',
        token: platformSetup.token,
        org: platformSetup.org,
      });
      await writeObservabilityEnv({
        projectPath: targetPath,
        token: result.token,
        projectId: result.projectId,
        endpoint: result.tracesEndpoint,
      });
      platformEnvWritten = true;
      observabilitySummary = `${color.green('Mastra platform enabled.')}\n\nProject: ${color.cyan(result.projectName)} (${result.orgName})\nWrote ${color.cyan('MASTRA_PLATFORM_ACCESS_TOKEN')} and ${color.cyan('MASTRA_PROJECT_ID')} to ${color.cyan('.env')}.`;
      analytics?.trackEvent('cli_observability_outcome', { command: 'create', outcome: 'completed' });
    } catch (error) {
      platformError = error;
    }
  }

  if (platformError !== undefined) {
    analytics?.trackEvent('cli_observability_outcome', { command: 'create', outcome: 'failed' });
    const message = platformError instanceof Error ? platformError.message : 'Unknown error';
    try {
      await writeObservabilityEnv({ projectPath: targetPath });
      platformEnvWritten = true;
    } catch {}
    const placeholderSummary = platformEnvWritten
      ? `Empty ${color.cyan('MASTRA_PLATFORM_ACCESS_TOKEN')} and ${color.cyan('MASTRA_PROJECT_ID')} placeholders were added to your ${color.cyan('.env')} file.\n\n`
      : '';
    observabilitySummary = `${color.yellow('Could not connect this project to Mastra platform automatically:')} ${message}\n\n${placeholderSummary}1. Visit ${color.cyan('https://projects.mastra.ai')} to create a project and an access token.\n2. Paste the token into ${color.cyan('MASTRA_PLATFORM_ACCESS_TOKEN')} and the project id into ${color.cyan('MASTRA_PROJECT_ID')}.`;
  }

  if (mode === 'managed') {
    const apiKeySummary = gatewaySummary
      ? gatewaySummary
      : llmApiKey
        ? selectedApiKeyWritten
          ? `Your ${selectedApiKeyEnv} value was written to ${color.cyan('.env')}.`
          : `Set ${selectedApiKeyEnv} in ${color.cyan('.env')} before starting.`
        : platformEnvWritten
          ? `Set ${selectedApiKeyEnv} in ${color.cyan('.env')} before starting.`
          : `Copy ${color.cyan('.env.example')} to ${color.cyan('.env')} and set ${selectedApiKeyEnv} before starting.`;
    p.note(
      `${color.green('Success!')}\n\n${apiKeySummary}${observabilitySummary ? `\n\n${observabilitySummary}` : ''}`,
    );
  } else if (mode === 'template') {
    p.note(
      `${color.green('Success!')}\n\nCreate a ${color.cyan('.env')} file if the template requires environment variables.`,
    );
  }

  postCreate({ projectName, packageManager, skillPath: postSetup.skillPath });
};

async function setUpGateway({
  token,
  org,
  projectName,
  signal,
}: {
  token: string;
  org: { orgId: string; orgName: string };
  projectName: string;
  signal: AbortSignal;
}): Promise<GatewaySetupResult> {
  // Without a spinner the terminal looks stuck while the key is created and the balance is read.
  const spinner = p.spinner();
  spinner.start('Setting up your Gateway key...');
  let spinning = true;
  let key: Awaited<ReturnType<typeof createGatewayApiKey>> | undefined;
  try {
    key = await createGatewayApiKey(token, org.orgId, projectName, signal);
    // Credits are optional: a failed balance read still keeps the new key.
    let credits: Awaited<ReturnType<typeof getGatewayCredits>> | undefined;
    try {
      credits = await getGatewayCredits(token, org.orgId, signal);
    } catch (error) {
      if (signal.aborted) throw error;
    }
    spinner.stop(`Created a Gateway key in ${org.orgName}.`);
    spinning = false;

    let openedDashboard = false;
    if (credits) {
      try {
        openedDashboard = await offerGatewayCredits({ orgId: org.orgId, credits, signal });
      } catch (error) {
        if (signal.aborted) throw error;
      }
    }
    return {
      status: 'ready',
      apiKey: key.apiKey,
      keyId: key.keyId,
      orgName: org.orgName,
      creditsUrl: creditsPageUrl(org.orgId),
      remaining: credits?.remaining,
      unlimited: credits?.unlimited,
      openedDashboard,
    };
  } catch (error) {
    if (spinning) spinner.stop('Could not set up a Gateway key.');
    if (signal.aborted) {
      // Create failed or was cancelled after the key was made: nothing will use it.
      await discardGatewayKey({ token, orgId: org.orgId, keyId: key?.keyId });
      throw error;
    }
    return { status: 'failed', error };
  }
}

/** Revoke a key no project ended up with. Best effort: a failure here shouldn't hide the real one. */
async function discardGatewayKey({ token, orgId, keyId }: { token: string; orgId: string; keyId?: string }) {
  if (!keyId) return;
  try {
    await revokeGatewayApiKey(token, orgId, keyId);
  } catch {
    // The key stays listed in the dashboard, where it can be revoked by hand.
  }
}

/** The Gateway key that was created but won't be written to a project. */
async function discardUnusedGatewayKey(platformSetup: PlatformSetupResult | undefined) {
  if (platformSetup?.status !== 'ready' || platformSetup.gateway?.status !== 'ready') return;
  await discardGatewayKey({
    token: platformSetup.token,
    orgId: platformSetup.org.orgId,
    keyId: platformSetup.gateway.keyId,
  });
}

async function finishGatewaySetup({
  projectPath,
  platformSetup,
  analytics,
}: {
  projectPath: string;
  platformSetup: PlatformSetupResult | undefined;
  analytics: PosthogAnalytics | null | undefined;
}): Promise<string> {
  const envName = color.cyan(GATEWAY_API_KEY_ENV);
  const manualSteps = `Get a key at ${color.cyan('https://gateway.mastra.ai')} and set ${envName} in ${color.cyan('.env')}.`;
  const gateway = platformSetup?.status === 'ready' ? platformSetup.gateway : undefined;

  if (gateway?.status !== 'ready') {
    const error =
      gateway?.status === 'failed'
        ? gateway.error
        : platformSetup?.status === 'failed'
          ? platformSetup.error
          : undefined;
    analytics?.trackEvent('cli_gateway_outcome', { command: 'create', outcome: error ? 'failed' : 'skipped' });
    const reason =
      error instanceof Error ? `${color.yellow('Could not create a Gateway key:')} ${error.message}\n\n` : '';
    return `${reason}${manualSteps}`;
  }

  if (!(await writeManagedApiKey({ projectPath, apiKeyEnv: GATEWAY_API_KEY_ENV, apiKey: gateway.apiKey }))) {
    await discardUnusedGatewayKey(platformSetup);
    analytics?.trackEvent('cli_gateway_outcome', { command: 'create', outcome: 'failed' });
    return `${color.yellow('Could not write the Gateway key to .env.')}\n\n${manualSteps}`;
  }

  analytics?.trackEvent('cli_gateway_outcome', {
    command: 'create',
    outcome: 'completed',
    opened_dashboard: gateway.openedDashboard ?? false,
  });
  const written = `Your Gateway key was written to ${color.cyan('.env')} as ${envName}.`;
  const creditsUrl = color.cyan(gateway.creditsUrl);
  if (gateway.unlimited) {
    return `${written}\n${gateway.orgName} has unlimited Gateway credits.`;
  }
  if (gateway.remaining === undefined) {
    return `${written}\nModel calls are paid per token from Gateway credits. Check your balance in the Mastra dashboard: ${creditsUrl}`;
  }
  if (gateway.remaining === 0) {
    return `${written}\n${color.yellow('Model calls fail until you add Gateway credits:')} ${creditsUrl}`;
  }
  return `${written}\nBalance: ${formatCredits(gateway.remaining)} in ${gateway.orgName}. Model calls are paid per token from these credits.`;
}

interface PostCreateSetupResult {
  skillsAgents: AgentResult[0][];
  skillsOutcome: 'installed' | 'failed' | 'opted_out';
  /** Path of the installed Mastra SKILL.md, relative to the project root. */
  skillPath?: string;
  gitOutcome: 'initialized' | 'failed' | 'opted_out' | 'parent_worktree' | 'target_worktree';
  hasFailure: boolean;
}

// `skills add` puts its main copy in .agents/skills and links agent folders to it.
// When Claude Code is the only agent, the copy lands in .claude/skills instead.
const MASTRA_SKILL_DIRECTORIES = ['.agents/skills/mastra', '.claude/skills/mastra'];

function findInstalledSkillPath(projectPath: string): string | undefined {
  return MASTRA_SKILL_DIRECTORIES.map(directory => `${directory}/SKILL.md`).find(skillPath =>
    fsSync.existsSync(path.join(projectPath, skillPath)),
  );
}

async function runPostCreateSetup({
  projectPath,
  installSkills,
  initializeGit,
  invocationIsGitWorktree,
}: {
  projectPath: string;
  installSkills: boolean;
  initializeGit: boolean;
  invocationIsGitWorktree: boolean;
}): Promise<PostCreateSetupResult> {
  let skillsAgents: AgentResult[] = [];
  let skillsOutcome: PostCreateSetupResult['skillsOutcome'] = 'opted_out';

  if (installSkills) {
    try {
      skillsAgents = await detectCodingAgentSkills();
      const result = await installMastraSkills({
        directory: projectPath,
        agents: skillsAgents.map(([_, skill]) => skill),
      });
      skillsOutcome = result.success ? 'installed' : 'failed';
    } catch {
      skillsOutcome = 'failed';
    }
  }

  let gitOutcome: PostCreateSetupResult['gitOutcome'];
  if (!initializeGit) {
    gitOutcome = 'opted_out';
  } else if (invocationIsGitWorktree) {
    gitOutcome = 'parent_worktree';
  } else if (await isGitInitialized({ cwd: projectPath })) {
    gitOutcome = 'target_worktree';
  } else {
    try {
      await gitInit({ cwd: projectPath });
      gitOutcome = 'initialized';
    } catch {
      gitOutcome = 'failed';
    }
  }

  return {
    skillsAgents: skillsAgents.map(([executable, _]) => executable),
    skillsOutcome,
    skillPath: skillsOutcome === 'installed' ? findInstalledSkillPath(projectPath) : undefined,
    gitOutcome,
    hasFailure: skillsOutcome === 'failed' || gitOutcome === 'failed',
  };
}

const AGENT_MAP: Record<AgentResult[0], string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  'cursor-agent': 'Cursor',
  droid: 'Droid',
  gemini: 'Gemini',
  opencode: 'OpenCode',
  pi: 'Pi',
  '': 'Universal',
};

function formatPostCreateSetup(result: PostCreateSetupResult): string {
  const agents = result.skillsAgents.map(agent => AGENT_MAP[agent]).join(', ');
  const skillsSummary =
    result.skillsOutcome === 'opted_out'
      ? 'Skipped skills (--no-skills).'
      : result.skillsOutcome === 'installed'
        ? `Installed skills for ${agents}.`
        : `Could not install skills${agents ? ` for ${agents}` : ''}.`;

  const gitSummaries: Record<PostCreateSetupResult['gitOutcome'], string> = {
    initialized: 'Initialized git.',
    failed: 'Could not initialize git.',
    opted_out: 'Skipped git (--no-git).',
    parent_worktree: 'Skipped git because the project is inside an existing worktree.',
    target_worktree: 'Skipped git because the project already contains git metadata.',
  };

  return `${skillsSummary} ${gitSummaries[result.gitOutcome]}`;
}

const postCreate = ({
  projectName,
  packageManager,
  skillPath,
}: {
  projectName: string;
  packageManager: string;
  skillPath?: string;
}) => {
  const skillHint = skillPath
    ? `\n\n   ${color.green('Coding agents:')} read ${color.cyan(`${projectName}/${skillPath}`)} before writing Mastra code.`
    : '';
  p.outro(`
   ${color.green('To start your project:')}

    ${color.cyan('cd')} ${projectName}
    ${color.cyan(`${packageManager} run dev`)}${skillHint}
  `);
};

const MONOREPO_SPECIFIER_PREFIXES = ['workspace:', 'catalog:', 'link:', 'file:'];
const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
  'overrides',
  'resolutions',
] as const;

function findMonorepoOnlyDependencies(packageJson: Record<string, unknown>): string[] {
  const found: string[] = [];
  const pnpmOverrides = (packageJson.pnpm as { overrides?: unknown } | undefined)?.overrides;
  const dependencyMaps = [...DEPENDENCY_FIELDS.map(field => packageJson[field]), pnpmOverrides];
  for (const dependencies of dependencyMaps) {
    if (!dependencies || typeof dependencies !== 'object') continue;
    for (const [name, specifier] of Object.entries(dependencies)) {
      if (typeof specifier === 'string' && MONOREPO_SPECIFIER_PREFIXES.some(prefix => specifier.startsWith(prefix))) {
        found.push(`${name}@${specifier}`);
      }
    }
  }
  return found;
}

async function validateGitHubProject(
  source: GitHubTemplateSource,
): Promise<{ isValid: boolean; errors: string[]; ref?: string }> {
  const errors: string[] = [];
  const { owner, repo } = source;
  const refs = source.ref ? [source.ref] : ['main', 'master'];
  const prefix = source.path ? `${source.path}/` : '';
  const packageJsonPath = `${prefix}package.json`;
  const indexPath = `${prefix}src/mastra/index.ts`;
  const checkedRefs = refs.join(' or ');

  try {
    let packageJsonContent: string | null = null;
    let indexContent: string | null = null;
    let validatedRef: string | undefined;

    for (const ref of refs) {
      try {
        const packageJsonResponse = await fetch(
          `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${packageJsonPath}`,
        );
        if (!packageJsonResponse.ok) continue;

        packageJsonContent = await packageJsonResponse.text();
        validatedRef = ref;
        const indexResponse = await fetch(`https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${indexPath}`);
        if (indexResponse.ok) indexContent = await indexResponse.text();
        break;
      } catch {
        // Try the next ref.
      }
    }

    if (!packageJsonContent) {
      errors.push(`Could not fetch ${packageJsonPath} from ${owner}/${repo} at ${checkedRefs}`);
      return { isValid: false, errors };
    }

    try {
      const packageJson = JSON.parse(packageJsonContent);
      const hasMastraCore =
        packageJson.dependencies?.['@mastra/core'] ||
        packageJson.devDependencies?.['@mastra/core'] ||
        packageJson.peerDependencies?.['@mastra/core'];
      if (!hasMastraCore) errors.push(`Missing @mastra/core dependency in ${packageJsonPath}`);

      const monorepoOnly = findMonorepoOnlyDependencies(packageJson);
      if (monorepoOnly.length > 0) {
        errors.push(
          `${packageJsonPath} uses monorepo-only dependency specifiers: ${monorepoOnly.join(', ')}. The template must be a standalone project.`,
        );
      }
    } catch {
      errors.push(`Invalid ${packageJsonPath} format`);
    }

    if (!indexContent) {
      errors.push(`Missing ${indexPath} file`);
    } else if (
      !indexContent.includes('export') ||
      (!indexContent.includes('new Mastra') && !indexContent.includes('Mastra('))
    ) {
      errors.push(`${indexPath} does not export a Mastra instance`);
    }

    return { isValid: errors.length === 0, errors, ref: validatedRef };
  } catch (error) {
    errors.push(`Failed to validate GitHub repository: ${error instanceof Error ? error.message : 'Unknown error'}`);
    return { isValid: false, errors };
  }
}

function createFromGitHubSource(source: GitHubTemplateSource): Template {
  const { owner, repo, path: templatePath } = source;

  return {
    githubUrl: toRepositoryUrl(source),
    source,
    title: templatePath ? `${owner}/${repo}/${templatePath}` : `${owner}/${repo}`,
    slug: templatePath ? templatePath.split('/').at(-1)! : repo,
    agents: [],
    mcp: [],
    tools: [],
    networks: [],
    workflows: [],
  };
}

async function resolveTemplate(mode: Exclude<CreateMode, 'empty'>, template?: string | boolean): Promise<Template> {
  if (mode === 'managed') return DEFAULT_TEMPLATE;

  if (template === true) {
    const templates = await loadTemplates();
    const selected = await runCreatePrompt(signal => selectTemplate(templates, { signal }));
    if (!selected) cancelCreate();
    return selected;
  }

  if (typeof template !== 'string') {
    throw new Error('No template selected');
  }

  const parsed = parseTemplateInput(template);
  if (parsed.kind === 'github') {
    const spinner = p.spinner();
    spinner.start('Validating GitHub template...');
    const validation = await validateGitHubProject(parsed.source);
    if (!validation.isValid) {
      spinner.stop('Validation failed');
      p.log.error('This does not appear to be a valid Mastra project:');
      validation.errors.forEach(error => p.log.error(`  - ${error}`));
      throw new Error('Invalid Mastra project');
    }
    spinner.stop('Valid Mastra project ✓');
    // degit clones the default branch when no ref is given, so pin a subfolder to the ref that was validated.
    const source = parsed.source.path && !parsed.source.ref ? { ...parsed.source, ref: validation.ref } : parsed.source;
    return createFromGitHubSource(source);
  }

  const templates = await loadTemplates();
  const found = findTemplateByName(templates, parsed.name);
  if (!found) {
    p.log.error(`Template "${template}" not found. Available templates:`);
    templates.forEach(availableTemplate =>
      p.log.info(`  - ${availableTemplate.title} (use: ${availableTemplate.slug.replace('template-', '')})`),
    );
    throw new Error(`Template "${template}" not found`);
  }
  return found;
}
