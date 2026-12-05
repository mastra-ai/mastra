/**
 * Native Sandbox Types
 *
 * Configuration types for OS-native sandboxing backends.
 */

/**
 * Available isolation backends.
 * - 'none': No sandboxing (direct execution on host)
 * - 'seatbelt': macOS sandbox-exec (built-in)
 * - 'bwrap': Linux bubblewrap (requires installation)
 */
export type IsolationBackend = 'none' | 'seatbelt' | 'bwrap';

/**
 * Configuration for native sandboxing.
 * These options control filesystem and network access within the sandbox.
 */
export interface NativeSandboxConfig {
  /**
   * Allow network access from within the sandbox.
   * @default false
   */
  allowNetwork?: boolean;

  /**
   * Additional paths to allow read-only access to.
   * These paths will be mounted/allowed in addition to system defaults.
   */
  readOnlyPaths?: string[];

  /**
   * Additional paths to allow read-write access to.
   * By default, only the workspace directory has write access.
   */
  readWritePaths?: string[];

  /**
   * Paths that are readable but never writable, even when nested inside the
   * workspace or a `readWritePaths` entry. Applied after every write grant so
   * it always wins — including when the same directory is also mounted
   * read-write elsewhere. Mounted filesystems with `readOnly: true` are added
   * here automatically. Ignored when a custom `bwrapArgs` or user-written
   * `seatbeltProfilePath` replaces the generated policy.
   */
  denyWritePaths?: string[];

  /**
   * Allow executing system binaries (node, python, etc.)
   * When false, only binaries within the workspace can be executed.
   * @default true
   */
  allowSystemBinaries?: boolean;

  /**
   * Path to a custom seatbelt profile file (macOS only).
   * If the file exists, its contents are used as the sandbox profile.
   * If the file doesn't exist, a default profile is generated and written to this path.
   * Must contain valid SBPL (Sandbox Profile Language) if provided.
   * A profile you wrote is used exactly as written: mounted filesystem paths are not added
   * to it, so the profile must already allow access to the paths you mount. A generated
   * profile does allow mounted paths. Generated profiles carry a marker comment, so a later
   * run regenerates them instead of reading them back as user-authored SBPL. To edit a
   * generated profile and keep the edits, delete that marker comment: the file then counts
   * as yours, and mounted paths are no longer added to it.
   */
  seatbeltProfilePath?: string;

  /**
   * Custom bwrap arguments (Linux only).
   * When provided, these completely replace the default bwrap arguments.
   * The command and its args are appended after these.
   */
  bwrapArgs?: string[];

  /**
   * Stop sandboxed commands from creating their own user namespaces (Linux only).
   * Adds `--unshare-user --disable-userns` to the generated bwrap arguments, so
   * commands like `unshare -U` fail inside the sandbox. Requires bubblewrap 0.8.0+.
   * Ignored when custom `bwrapArgs` are provided.
   * @default false
   */
  disableUserNamespaces?: boolean;

  /**
   * Restrict the sandbox's working directory to read-only access.
   * Spawned processes can read but not write files in the working directory.
   * Enforced at the OS level (seatbelt profile / bwrap --ro-bind); ignored when isolation is 'none'.
   * Exceptions:
   * - Paths listed in `readWritePaths` and mounted filesystem targets remain writable,
   *   except mounts whose filesystem is `readOnly` (see `denyWritePaths`).
   * - Providing custom `bwrapArgs` or `seatbeltProfilePath` replaces the generated
   *   sandbox policy and may bypass this read-only restriction entirely.
   *
   * @default false
   */
  readOnly?: boolean;
}

/**
 * Result of sandbox backend detection.
 */
export interface SandboxDetectionResult {
  /** The detected/recommended backend */
  backend: IsolationBackend;
  /** Whether the backend is available and functional */
  available: boolean;
  /** Human-readable message about the detection result */
  message: string;
}
