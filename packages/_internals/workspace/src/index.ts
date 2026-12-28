export {
  SETUP_MARKER_DIR,
  SETUP_MARKER_PATH,
  WORKSPACE_SETUP_MARKER_PATH,
  SETUP_FAILED_MARKER_PATH,
  repoSetupMarkerPath,
  normalizeSetupCommands,
  setupMarkerContent,
  setupMarkerCommand,
  workspaceSetupSteps,
  guardedSetupCommand,
  type GuardedSetupCommandOptions,
  CLONE_FAILED_MARKER_DIR,
  repoCloneFailedPath,
  guardedRepoSteps,
  type GuardedRepoSteps,
  type GuardedRepoStepsOptions,
  REPO_HELPER_PATH,
  repoHelperInstallCommand,
  REPO_RESULT_PREFIX,
  parseRepoResult,
  type RepoResult,
  type RepoResultStep,
} from './setup-marker';
export { repoCloneCommand, type RepoCloneCommandOptions } from './repo-clone';
export {
  FILE_COMMAND_EXIT,
  shellQuote,
  siblingTempPath,
  copyCommand,
  moveNoClobberCommand,
  appendFromCommand,
  linkNoClobberCommand,
  type CopyCommandOptions,
} from './file-commands';
export {
  FilesApiFilesystem,
  type FilesApi,
  type FilesApiEntry,
  type FilesApiErrorKind,
  type FilesCommandResult,
} from './files-api-filesystem';
export {
  ATTACH_TIMEOUT_MS,
  CommandsApiProcessManager,
  CommandsApiProcessHandle,
  SANDBOX_TIMEOUT_GRACE_MS,
  type CommandsApi,
  type CommandsApiHandle,
  type CommandsApiOperation,
  type CommandsApiProcessManagerOptions,
  type CommandsApiStreamOptions,
} from './commands-api-process-manager';
export {
  SandboxAsleepError,
  SandboxConnectionLostError,
  SandboxGoneError,
  SandboxUnresponsiveError,
} from './sandbox-errors';
