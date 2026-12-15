import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import https from 'node:https';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import * as p from '@clack/prompts';
import degit from 'degit';
import { execa } from 'execa';
import { HttpsProxyAgent } from 'https-proxy-agent';
import yoctoSpinner from 'yocto-spinner';

import { getPackageManager } from '../commands/utils';
import { toDegitSource, toRepositoryUrl } from './github-template-source';
import type { GitHubTemplateSource } from './github-template-source';
import type { PackageManager } from './package-manager';
import type { Template } from './template-utils';

const INTERRUPT_SIGNALS = ['SIGINT', 'SIGTERM'] as const;

function startSpinner(text: string, signal?: AbortSignal, silent = false) {
  if (silent) return undefined;
  if (!signal) return yoctoSpinner({ text }).start();

  const existingListeners = new Map(
    INTERRUPT_SIGNALS.map(interruptSignal => [interruptSignal, new Set(process.listeners(interruptSignal))]),
  );
  const spinner = yoctoSpinner({ text }).start();

  // The caller owns interruption handling so its finally block can clean up before the process exits.
  for (const interruptSignal of INTERRUPT_SIGNALS) {
    for (const listener of process.listeners(interruptSignal)) {
      if (!existingListeners.get(interruptSignal)?.has(listener)) {
        process.removeListener(interruptSignal, listener);
      }
    }
  }

  return spinner;
}

export interface CloneTemplateOptions {
  template: Template;
  projectName: string;
  targetDir?: string;
  branch?: string;
  signal?: AbortSignal;
  silent?: boolean;
}

export async function cloneTemplate(options: CloneTemplateOptions): Promise<string> {
  const { template, projectName, targetDir, branch, signal, silent = false } = options;
  const projectPath = targetDir ? path.resolve(targetDir, projectName) : path.resolve(projectName);

  const spinner = startSpinner(`Cloning template "${template.title}"...`, signal, silent);
  let ownsProjectPath = false;

  try {
    // Check if directory already exists
    if (await directoryExists(projectPath)) {
      spinner?.error(`Directory ${projectName} already exists`);
      throw new Error(`Directory ${projectName} already exists`);
    }

    ownsProjectPath = true;

    // Clone the repository without git history
    await cloneRepositoryWithoutGit(template, projectPath, branch, signal);

    // Update package.json with new project name
    await updatePackageJson(projectPath, projectName);

    spinner?.success(`Template "${template.title}" cloned successfully to ${projectName}`);
    return projectPath;
  } catch (error) {
    if (ownsProjectPath) {
      await fs.rm(projectPath, { recursive: true, force: true });
    }
    spinner?.error(`Failed to clone template: ${error instanceof Error ? error.message : 'Unknown error'}`);
    throw error;
  }
}

async function directoryExists(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

async function downloadTemplateWithSignal(
  url: string,
  destination: string,
  signal: AbortSignal,
  proxy?: string,
  redirects = 5,
): Promise<void> {
  signal.throwIfAborted();

  await new Promise<void>((resolve, reject) => {
    let pipelinePromise: Promise<void> | undefined;
    let requestError: Error | undefined;
    const request = https.get(
      url,
      { signal, ...(proxy ? { agent: new HttpsProxyAgent(proxy, { signal }) } : {}) },
      response => {
        const status = response.statusCode ?? 0;

        if (status >= 400) {
          response.resume();
          reject(new Error(response.statusMessage || `Request failed with status ${status}`));
          return;
        }

        if (status >= 300) {
          response.resume();
          const location = response.headers.location;
          if (!location) {
            reject(new Error('redirect response without Location header'));
            return;
          }
          if (redirects <= 0) {
            reject(new Error('too many redirects'));
            return;
          }
          let nextUrl: URL;
          try {
            nextUrl = new URL(location, url);
          } catch (error) {
            reject(error);
            return;
          }
          if (nextUrl.protocol !== 'https:') {
            reject(new Error(`refusing redirect to non-https URL: ${nextUrl.href}`));
            return;
          }
          pipelinePromise = downloadTemplateWithSignal(nextUrl.href, destination, signal, proxy, redirects - 1);
          pipelinePromise.then(
            () => {
              if (requestError) reject(requestError);
              else resolve();
            },
            redirectError => reject(requestError ?? redirectError),
          );
          return;
        }

        // pipeline waits for the write stream to close after abort, so cleanup
        // cannot remove the destination while the download can still write to it.
        pipelinePromise = pipeline(response, createWriteStream(destination), { signal });
        pipelinePromise.then(
          () => {
            if (requestError) reject(requestError);
            else resolve();
          },
          pipelineError => reject(requestError ?? pipelineError),
        );
      },
    );

    request.on('error', error => {
      if (pipelinePromise) {
        // A request error can arrive while the write stream is still closing.
        // Wait for pipeline to settle before rejecting so cleanup cannot race it.
        requestError ??= error;
      } else {
        reject(error);
      }
    });
  });
}

type DegitOptions = NonNullable<Parameters<typeof degit>[1]>;
type DegitGitClient = NonNullable<DegitOptions['git']>;

async function runGit(args: string[], signal: AbortSignal, cwd?: string) {
  const detached = process.platform !== 'win32';
  const child = execa('git', args, {
    ...(cwd ? { cwd } : {}),
    cancelSignal: signal,
    forceKillAfterDelay: 500,
    ...(detached ? { detached: true } : {}),
  });

  const killTree = () => {
    if (detached && child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL');
        return;
      } catch {
        // Fall back to killing the process directly if the group is already gone.
      }
    }
    child.kill?.('SIGKILL');
  };

  signal.addEventListener('abort', killTree, { once: true });
  try {
    return await child;
  } finally {
    signal.removeEventListener('abort', killTree);
  }
}

function createAbortableGitClient(signal: AbortSignal): DegitGitClient {
  return {
    async fetchRefs(repo) {
      signal.throwIfAborted();
      const repository = repo.transport === 'ssh' ? repo.ssh : repo.url;
      const { stdout } = await runGit(['ls-remote', repository], signal);
      const refs: Awaited<ReturnType<DegitGitClient['fetchRefs']>> = [];

      for (const line of stdout.split('\n')) {
        const [hash, name] = line.split('\t');
        if (!hash || !name) continue;

        if (name === 'HEAD') {
          refs.push({ hash, type: 'HEAD' });
        } else if (name.startsWith('refs/heads/')) {
          refs.push({ hash, name: name.slice('refs/heads/'.length), type: 'branch' });
        } else if (name.startsWith('refs/tags/') && !name.endsWith('^{}')) {
          refs.push({ hash, name: name.slice('refs/tags/'.length), type: 'tag' });
        }
      }

      return refs;
    },
    async clone(repo, destination, ref) {
      signal.throwIfAborted();
      const repository = repo.transport === 'ssh' ? repo.ssh : repo.url;
      const args = ['clone', '--depth', '1'];
      if (ref && ref !== 'HEAD') args.push('--branch', ref);
      args.push(repository, destination);

      await runGit(args, signal, process.cwd());
      await fs.rm(path.join(destination, '.git'), { recursive: true, force: true });
    },
  };
}

async function cloneWithDegit(source: string, targetPath: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();

  try {
    if (signal) {
      const fetch = (url: string, destination: string, proxy?: string) =>
        downloadTemplateWithSignal(url, destination, signal, proxy);
      await degit(source, { fetch, git: createAbortableGitClient(signal) }).clone(targetPath);
    } else {
      await degit(source).clone(targetPath);
    }
  } catch (error) {
    if (!signal?.aborted) throw error;
  }

  signal?.throwIfAborted();
}

async function cloneRepositoryWithoutGit(
  template: Template,
  targetPath: string,
  branch?: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();

  const source = template.source;
  // A ref the user asked for always wins over the internal branch (e.g. beta).
  const ref = source ? (source.ref ?? branch) : branch;
  const repoUrl = source ? toRepositoryUrl(source) : template.githubUrl;
  const degitSource = source
    ? toDegitSource({ ...source, ref })
    : `${template.githubUrl.replace('https://github.com/', '')}${branch ? `#${branch}` : ''}`;

  try {
    await cloneWithDegit(degitSource, targetPath, signal);
    signal?.throwIfAborted();

    if ((await fs.readdir(targetPath)).length === 0) {
      throw new Error('degit completed without cloning template files');
    }
  } catch {
    if (signal?.aborted) signal.throwIfAborted();

    // Degit can leave partial output behind, so reset only this clone-owned destination before the fallback.
    await fs.rm(targetPath, { recursive: true, force: true });

    try {
      if (source?.path) {
        await cloneSubfolderWithGit(source, ref, targetPath, signal);
        return;
      }

      const gitArgs = ['clone'];
      if (ref) {
        gitArgs.push('--branch', ref);
      }
      gitArgs.push(repoUrl, targetPath);

      await execa('git', gitArgs, {
        cwd: process.cwd(),
        ...(signal ? { cancelSignal: signal } : {}),
      });
      signal?.throwIfAborted();

      const gitDir = path.join(targetPath, '.git');
      if (await directoryExists(gitDir)) {
        await fs.rm(gitDir, { recursive: true, force: true });
      }
    } catch (gitError) {
      if (signal?.aborted) signal.throwIfAborted();
      throw new Error(`Failed to clone repository: ${gitError instanceof Error ? gitError.message : 'Unknown error'}`);
    }
  }
}

async function cloneSubfolderWithGit(
  source: GitHubTemplateSource,
  ref: string | undefined,
  targetPath: string,
  signal?: AbortSignal,
): Promise<void> {
  const templatePath = source.path!;
  // Keep the temporary clone beside the target so the final move stays on one filesystem.
  const tempDir = await fs.mkdtemp(path.join(path.dirname(targetPath), '.mastra-template-'));

  try {
    const cloneDir = path.join(tempDir, 'repo');
    const gitArgs = ['clone', '--depth', '1'];
    if (ref) {
      gitArgs.push('--branch', ref);
    }
    gitArgs.push(toRepositoryUrl(source), cloneDir);

    await execa('git', gitArgs, {
      cwd: process.cwd(),
      ...(signal ? { cancelSignal: signal } : {}),
    });
    signal?.throwIfAborted();

    const subfolder = path.join(cloneDir, ...templatePath.split('/'));
    if (!(await isNonEmptyDirectoryInside(subfolder, cloneDir))) {
      throw new Error(
        `Template path "${templatePath}" was not found in ${source.owner}/${source.repo}${ref ? ` at ${ref}` : ''}`,
      );
    }

    await fs.rename(subfolder, targetPath);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

async function isNonEmptyDirectoryInside(dirPath: string, rootPath: string): Promise<boolean> {
  try {
    // Symlinks in the template path must not pull files from outside the clone.
    const stat = await fs.lstat(dirPath);
    if (!stat.isDirectory()) return false;
    const [realDir, realRoot] = await Promise.all([fs.realpath(dirPath), fs.realpath(rootPath)]);
    if (!realDir.startsWith(`${realRoot}${path.sep}`)) return false;
    return (await fs.readdir(dirPath)).length > 0;
  } catch {
    return false;
  }
}

async function updatePackageJson(projectPath: string, projectName: string): Promise<void> {
  const packageJsonPath = path.join(projectPath, 'package.json');

  try {
    const packageJsonContent = await fs.readFile(packageJsonPath, 'utf-8');
    const packageJson = JSON.parse(packageJsonContent);

    // Update the name field
    packageJson.name = projectName;

    // Write back the updated package.json
    await fs.writeFile(packageJsonPath, JSON.stringify(packageJson, null, 2), 'utf-8');
  } catch (error) {
    // It's okay if package.json doesn't exist or can't be updated
    p.log.warn(`Could not update package.json: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function installDependencies(
  projectPath: string,
  packageManager?: PackageManager,
  timeout?: number,
  signal?: AbortSignal,
  silent = false,
): Promise<void> {
  const spinner = startSpinner('Installing dependencies...', signal, silent);

  try {
    // Use provided package manager or detect from environment/globally
    const pm = packageManager || getPackageManager();

    await execa(pm, ['install'], {
      cwd: projectPath,
      timeout,
      killSignal: 'SIGTERM',
      ...(signal ? { cancelSignal: signal } : {}),
    });

    spinner?.success('Dependencies installed successfully');
  } catch (error) {
    spinner?.error(`Failed to install dependencies: ${error instanceof Error ? error.message : 'Unknown error'}`);
    throw error;
  }
}
