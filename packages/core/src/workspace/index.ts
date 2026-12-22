// Workspace
export * from './workspace';

// Factory host contract
export {
  FACTORY_SANDBOX_BRAND,
  FactorySandbox,
  isFactorySandbox,
  describeFactorySandbox,
  normalizeFactorySandboxSettings,
  type FactorySandboxContext,
  type FactoryRepositoryAccess,
  type FactorySandboxBuilds,
  type FactorySandboxBuild,
  type FactorySandboxBuildStart,
  type FactorySandboxBuildReadOptions,
  type FactorySandboxBuildStatus,
  type FactorySandboxDescription,
} from './factory-sandbox';

// LSP
export type { CustomLSPServer, LSPConfig, LSPDiagnostic, DiagnosticSeverity, LSPServerDef } from './lsp/types';

// Built-in Providers
export { LocalFilesystem, type LocalFilesystemOptions } from './filesystem';
export { CompositeFilesystem, type CompositeFilesystemConfig } from './filesystem';
export { LocalSandbox, type LocalSandboxOptions } from './sandbox';

// Base Classes for External Providers
export { MastraFilesystem, type FilesystemLifecycleHook, type MastraFilesystemOptions } from './filesystem';
export { getMimeType } from './filesystem';
export { MastraSandbox, SandboxProcessManager, ProcessHandle, UnsupportedStdinCloseError } from './sandbox';

// Errors
export * from './errors';
export {
  SandboxError,
  SandboxExecutionError,
  SandboxTimeoutError,
  SandboxNotReadyError,
  SandboxUnsupportedFeatureError,
  SandboxAbortError,
  SANDBOX_ASLEEP,
  isSandboxAsleepError,
  IsolationUnavailableError,
  MountError,
  MountNotSupportedError,
  FilesystemNotMountableError,
  type SandboxOperation,
} from './sandbox';

// Tools
export {
  createWorkspaceTools,
  resolveToolConfig,
  type WorkspaceToolConfig,
  type WorkspaceToolsConfig,
  type ExecuteCommandToolConfig,
  type ComputerToolConfig,
  type BackgroundProcessConfig,
  type BackgroundProcessMeta,
  type BackgroundProcessExitMeta,
  type ToolConfigContext,
  type ToolConfigWithArgsContext,
  type ToolDescriptionContext,
  type DynamicToolConfigValue,
  type WorkspaceToolHookContext,
  type WorkspaceToolBeforeHookResult,
  type WorkspaceToolAfterHookContext,
  type WorkspaceToolHooks,
  type ResolvedToolConfig,
  // Individual standalone tools
  readFileTool,
  writeFileTool,
  editFileTool,
  applyPatchTool,
  listFilesTool,
  deleteFileTool,
  fileStatTool,
  mkdirTool,
  searchTool,
  indexContentTool,
  executeCommandTool,
  createRecreateSandboxTool,
  RECREATE_SANDBOX_TOOL_ID,
  type RecreateSandboxToolOptions,
  createRestartSandboxTool,
  RESTART_SANDBOX_TOOL_ID,
  type RestartSandboxToolOptions,
  // Helpers
  requireWorkspace,
  requireFilesystem,
  requireSandbox,
  truncateOutput,
  DEFAULT_TAIL_LINES,
} from './tools';

// Lifecycle
export * from './lifecycle';

// Filesystem
export type {
  WorkspaceFilesystem,
  FileContent,
  FileStat,
  FileEntry,
  FilesystemInfo,
  ReadOptions,
  WriteOptions,
  ListOptions,
  RemoveOptions,
  CopyOptions,
  WalkEntry,
  WalkOptions,
  FilesystemGrepOptions,
  FilesystemGrepMatch,
  FilesystemGrepResult,
} from './filesystem';

// Mount types (provider-specific configs are in their respective packages)
export type { FilesystemMountConfig, MountResult, FilesystemIcon } from './filesystem';

// Sandbox
export {
  MountManager,
  supportsNetworking,
  supportsComputer,
  supportsComputerAccessibility,
  AccessibilityRefError,
  validateSandboxFileMode,
  assertModesUnsupported,
  MAX_SANDBOX_FILE_MODE,
} from './sandbox';
export type {
  WorkspaceSandbox,
  SandboxNetworking,
  SandboxComputer,
  ComputerScreenshot,
  ComputerScreenSize,
  ComputerPosition,
  ComputerAccessibility,
  AccessibilitySnapshot,
  AccessibilityNode,
  AccessibilityBounds,
  AccessibilityTreeOptions,
  AccessibilityRefErrorReason,
  SandboxFileInput,
  WriteFilesOptions,
  SandboxCloneOptions,
  SandboxStartOutcome,
  SandboxStartResult,
  ExecutionResult,
  CommandOptions,
  CommandResult,
  ExecuteCommandOptions,
  SandboxInfo,
  SandboxLifecycleHook,
  SandboxStartHook,
  SandboxStartOptions,
  MastraSandboxOptions,
  // Process management types
  ProcessInfo,
  SpawnProcessOptions,
} from './sandbox';
export type { MountManagerConfig, MountFn, OnMountHook, OnMountArgs, OnMountResult } from './sandbox';

// Native Sandbox
export type { IsolationBackend, NativeSandboxConfig, SandboxDetectionResult } from './sandbox';
export { detectIsolation, isIsolationAvailable, getRecommendedIsolation } from './sandbox';

// Constants
export { WORKSPACE_TOOLS_PREFIX, WORKSPACE_TOOLS, type WorkspaceToolName } from './constants';

// Search types
export type { TokenizeOptions } from './search';

// Shared types
export type { InstructionsOption } from './types';

// Glob Utilities
export {
  isGlobPattern,
  extractGlobBase,
  createGlobMatcher,
  matchGlob,
  type GlobMatcher,
  type GlobMatcherOptions,
} from './glob';

// Skills
export type {
  SkillFormat,
  SkillMetadata,
  Skill,
  SkillSearchResult,
  SkillSearchOptions,
  WorkspaceSkills,
  SkillsResolver,
  SkillsContext,
} from './skills';

// Skill Tools
export { createSkillTools, formatSkillActivation } from './skills';

// Skill Publishing
export type { SkillPublishResult } from './skills';
export { collectSkillForPublish, publishSkillFromSource } from './skills';

// Skill Source
export type { SkillSource, SkillSourceEntry, SkillSourceStat } from './skills';
export { LocalSkillSource } from './skills';

// Versioned Skill Sources
export { VersionedSkillSource } from './skills';
export { CompositeVersionedSkillSource, type VersionedSkillEntry } from './skills';
