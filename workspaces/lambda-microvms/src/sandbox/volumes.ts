/**
 * S3 Files volumes: Amazon S3 Files file systems the sandbox mounts in the MicroVM on every start and resume, before
 * `onStart`, so the workspace's files are ordinary local files to every tool.
 *
 * A MicroVM can't reach the file system's VPC, so mounts go through S3 Files' regional endpoints: the image needs
 * amazon-efs-utils 4.0.0 or later with `connection_mode = endpoint`. With `volumeCredentials`, the sandbox writes them to
 * a profile in root's AWS credentials file and renews them before they expire; efs-proxy rereads the profile, so a live
 * mount picks them up without remounting. Without them, efs-utils uses the VM's execution role.
 */
import { posix } from 'node:path';
import type { LambdaMicrovmsClientConfig } from '@aws-sdk/client-lambda-microvms';
import { SandboxError } from '@mastra/core/workspace';
import { isMountPointCommand } from './mounts/types';
import type { VmCommandOptions, VmCommandResult } from './vm-command';

/** A command run to its end in the VM, as root. */
export type VmRun = (command: string, options?: VmCommandOptions) => Promise<VmCommandResult>;
type Run = VmRun;

/** One S3 Files file system (or one of its access points) mounted at a path in the VM. */
export interface LambdaMicrovmVolume {
  /** The S3 Files file system's id (`fs-…`). */
  fileSystemId: string;
  /** Where it is mounted: an absolute path in the VM. */
  mountPath: string;
  /** Mount through this access point (`fsap-…`): its root directory and POSIX identity. The file system's root by default. */
  accessPointId?: string;
  /** Mount read-only. */
  readOnly?: boolean;
  /** The file system's region. The sandbox's region by default. */
  region?: string;
}

/**
 * The volumes to mount: a list, or a function the sandbox calls at every start and resume (and at `refreshVolumes()`),
 * for volumes that change over a sandbox's life (a volume added to the list is mounted at the next start, resume or
 * `refreshVolumes()`).
 */
export type LambdaMicrovmVolumes = LambdaMicrovmVolume[] | (() => Promise<LambdaMicrovmVolume[]>);

/** AWS credentials for mounting volumes, as any AWS SDK client takes them: fixed, or a provider called to renew them. */
export type LambdaMicrovmVolumeCredentials = NonNullable<LambdaMicrovmsClientConfig['credentials']>;

/** The profile of root's credentials file the mounts use (efs-utils `awsprofile`). */
const PROFILE = 'mastra-volumes';
/**
 * What the sandbox mounted on the VM, so a later start (in this process or another) knows what it owns: one file per
 * volume, written whole and moved into place, so two processes applying at once never lose each other's entries.
 */
const STATE_DIR = '/tmp/.mastra-volumes';
/** Held while a volume is mounted, so two processes sharing the VM never mount one path twice (stacked mounts). */
const LOCK_FILE = '/tmp/.mastra-volumes.lock';
/**
 * One mount try: efs-utils starts efs-proxy (its TLS tunnel to the endpoint), then tries the NFS mount itself up to 3
 * times, 15 s each (s3files-utils.conf `retry_nfs_mount_command_count` and `_timeout_sec`). A warm mount takes about a
 * second; a first mount of a new file system can need more than one of those tries. So a try gets efs-utils' own
 * budget (about 50 s with the tunnel) and some slack, rather than cutting off its last attempt.
 */
const TRY_MS = 75_000;
/** Each mount is tried twice, a second apart: a resumed VM's network can take a moment to come back. */
const TRIES = 2;
/** S3 Files' endpoints reauthenticate a mount every 5 minutes: credentials must still be valid at the next one. */
const REAUTH_MS = 5 * 60_000;
/** How long a mount point may take to answer `stat` before it counts as stale (its tunnel died during a suspend). */
const STAT_MS = 5_000;

const FSID = /^fs-[0-9a-f]+$/;
const FSAP = /^fsap-[0-9a-f]+$/;
const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;
const SAFE_MOUNT_PATH = /^\/[a-zA-Z0-9_.\-/]+$/;

export class VolumeMountError extends SandboxError {
  constructor(message: string, code = 'VOLUME_MOUNT_ERROR', details?: Record<string, unknown>) {
    super(message, code, details);
    this.name = 'VolumeMountError';
  }
}

/**
 * The VM has volumes mounted that the sandbox no longer lists, or lists with another file system, access point, mode
 * or region. Thrown by an apply that may not unmount them (`replaceVmOnVolumeRemoval`): the sandbox ends the VM.
 */
export class VolumesRemovedError extends VolumeMountError {
  constructor(readonly paths: string[]) {
    super(`Volumes no longer listed as mounted: ${paths.join(', ')}`, 'VOLUMES_REMOVED', { paths });
    this.name = 'VolumesRemovedError';
  }
}

interface Logger {
  debug(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
}

/**
 * What a mount is made with: a change remounts it. Includes where its credentials come from (the sandbox's profile or
 * the VM's role), so a process that adopts the VM with the other source remounts rather than keep a mount that reads a
 * profile it never renews; the credentials' values are left out, so a renewal never remounts.
 */
/** Whether two mount paths are the same, or one is inside the other. */
export const overlaps = (a: string, b: string): boolean => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

const keyOf = (v: LambdaMicrovmVolume, region: string, source: 'profile' | 'role') =>
  [v.fileSystemId, v.accessPointId ?? '', v.readOnly ? 'ro' : 'rw', v.region ?? region, source].join('|');

export class S3FilesVolumes {
  /** When the credentials are next renewed (ms since epoch). */
  #renewAt = 0;
  get #source(): 'profile' | 'role' {
    return this.opts.credentials ? 'profile' : 'role';
  }
  #renewing?: Promise<void>;
  /** Applies and renewals run one at a time: each rewrites the credentials file and the state record. */
  #queue: Promise<unknown> = Promise.resolve();
  #count = 0;
  #warnedShort = false;

  constructor(
    private readonly opts: {
      volumes: LambdaMicrovmVolumes;
      credentials?: LambdaMicrovmVolumeCredentials;
      region: () => Promise<string>;
      /** How long the VM may sit idle (unrenewed) before AWS suspends it: credentials must outlast it. */
      idleMs: number;
      logger: Logger;
      /** The workspace's own mount paths, which no volume may share or sit inside or around. */
      reserved?: () => string[];
    },
  ) {}

  #paths: string[] = [];

  /**
   * The volume mount paths as applied: during an apply, and after one that failed, the paths before it as well, since a
   * volume it was removing may still be mounted. A static list's paths count too, before its first apply and after the
   * caller changes the array.
   */
  get paths(): string[] {
    if (!Array.isArray(this.opts.volumes)) return this.#paths;
    return [...new Set([...this.#paths, ...this.opts.volumes.map(v => v.mountPath)])];
  }

  /** The paths applies recorded, without a static list's paths that no apply mounted yet. */
  get applied(): string[] {
    return this.#paths;
  }

  /** How many volumes the last start mounted. */
  get count(): number {
    return this.#count;
  }

  /** Whether the credentials are due for renewal. */
  get renewDue(): boolean {
    return !!this.opts.credentials && Date.now() >= this.#renewAt;
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(fn, fn);
    this.#queue = next.catch(() => {});
    return next;
  }

  /** The VM was replaced or ended: the next start writes the credentials again. */
  reset(): void {
    this.#renewAt = 0;
    this.#count = 0;
  }

  /** Run `fn` between applies and renewals, never during one (a workspace mount, so no apply changes the paths under it). */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.#serial(fn);
  }

  /** The volume mount paths as listed now (a `volumes` function is called), without mounting anything. */
  async currentPaths(): Promise<string[]> {
    return (await this.#list(await this.opts.region(), false)).map(v => v.mountPath);
  }

  async #list(region: string, checkReserved = true): Promise<LambdaMicrovmVolume[]> {
    const listed = typeof this.opts.volumes === 'function' ? await this.opts.volumes() : this.opts.volumes;
    // A copy is checked and applied: a list the caller changes meanwhile can't swap in a path no check saw.
    const v = listed.map(x => ({ ...x }));
    const paths = new Set<string>();
    for (const x of v) {
      if (!FSID.test(x.fileSystemId))
        throw new VolumeMountError(`Invalid S3 Files file system id: "${x.fileSystemId}"`);
      if (x.accessPointId !== undefined && !FSAP.test(x.accessPointId)) {
        throw new VolumeMountError(`Invalid S3 Files access point id: "${x.accessPointId}"`);
      }
      if (!REGION.test(x.region ?? region)) throw new VolumeMountError(`Invalid region: "${x.region ?? region}"`);
      // Normalized too (no `//`, `.`, `..` or trailing slash): the path is compared with the kernel's mount table.
      if (
        !SAFE_MOUNT_PATH.test(x.mountPath) ||
        posix.normalize(x.mountPath) !== x.mountPath ||
        x.mountPath.endsWith('/')
      ) {
        throw new VolumeMountError(
          `Invalid mount path: ${x.mountPath}. Must be an absolute path with alphanumeric, dash, dot, underscore, or slash characters only.`,
        );
      }
      if (paths.has(x.mountPath)) throw new VolumeMountError(`Two volumes are mounted at ${x.mountPath}`);
      // One inside another would be hidden by it (or hide it), depending on the order they are mounted in.
      const nested = [...paths].find(p => x.mountPath.startsWith(`${p}/`) || p.startsWith(`${x.mountPath}/`));
      if (nested)
        throw new VolumeMountError(`Volumes at ${nested} and ${x.mountPath} overlap: one is inside the other`);
      const mount = checkReserved ? this.opts.reserved?.().find(p => overlaps(p, x.mountPath)) : undefined;
      if (mount) throw new VolumeMountError(`The volume at ${x.mountPath} overlaps the workspace mount at ${mount}`);
      paths.add(x.mountPath);
    }
    // Only an apply records the paths: a look at the list without mounting (currentPaths) leaves the mounted ones known.
    // Added to, not replaced: the old ones stay reserved until the apply has unmounted what it removes.
    if (checkReserved) this.#paths = [...new Set([...this.#paths, ...paths])];
    return v;
  }

  /** Write the credentials to the profile, keeping root's other profiles, and set when they are next renewed. */
  async #writeCredentials(run: Run): Promise<void> {
    const given = this.opts.credentials;
    if (!given) return;
    const c = typeof given === 'function' ? await given() : given;
    for (const [k, v] of Object.entries({ accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey })) {
      if (!v || /[\r\n]/.test(v)) throw new VolumeMountError(`Volume credentials have no usable ${k}`);
    }
    if (c.expiration !== undefined && !Number.isFinite(c.expiration.getTime())) {
      throw new VolumeMountError('Volume credentials have an invalid expiration');
    }
    if (c.sessionToken && /[\r\n]/.test(c.sessionToken))
      throw new VolumeMountError('Volume credentials have an unusable sessionToken');
    const section =
      `[${PROFILE}]\naws_access_key_id = ${c.accessKeyId}\naws_secret_access_key = ${c.secretAccessKey}\n` +
      (c.sessionToken ? `aws_session_token = ${c.sessionToken}\n` : '');
    // efs-utils reads root's ~/.aws/credentials. The section comes on stdin, so the keys never show in a process list.
    const r = await run(
      // A failed read of the existing profiles fails the command, rather than replace the file without them.
      `umask 077 && mkdir -p /root/.aws && f=/root/.aws/credentials && t="$f.tmp.$$" && ` +
        `{ { if [ -f "$f" ]; then awk '/^\\[/{skip=($0=="[${PROFILE}]")} !skip' "$f"; fi && cat; } > "$t" && mv "$t" "$f" || { rm -f "$t"; false; }; }`,
      { stdin: section },
    );
    if (r.exitCode !== 0) throw new VolumeMountError(`Could not write the volume credentials: ${r.stderr || r.stdout}`);
    const now = Date.now();
    const expires = c.expiration?.getTime();
    if (expires === undefined) {
      this.#renewAt = Infinity;
      return;
    }
    // Renewed while there is still the idle time plus one reauthentication left, so a VM that idles until AWS suspends
    // it still holds valid credentials when it is resumed. Credentials too short-lived for that are renewed halfway.
    const margin = this.opts.idleMs + REAUTH_MS;
    if (expires - now < margin && !this.#warnedShort) {
      this.#warnedShort = true;
      this.opts.logger.warn(
        `Volume credentials last ${Math.round((expires - now) / 60_000)} min, less than the VM's idle time plus ${REAUTH_MS / 60_000} min: a mount can lose access while the VM sits idle`,
      );
    }
    // At the margin, never later: credentials that last at least the margin are renewed with the whole margin left.
    this.#renewAt = expires - now >= margin ? expires - margin : now + (expires - now) / 2;
  }

  /** Renew the credentials of live mounts (no remount). One renewal at a time. */
  renew(run: Run): Promise<void> {
    this.#renewing ??= this.#serial(() => this.#writeCredentials(run)).finally(() => (this.#renewing = undefined));
    return this.#renewing;
  }

  /**
   * Mount every listed volume that is not mounted (or is mounted with another configuration, or stale after a
   * suspend), renewing the credentials first. Volumes this sandbox mounted that are no longer listed are unmounted;
   * their paths are returned. Throws when a volume cannot be mounted. With `refuseRemoval`, throws VolumesRemovedError
   * before changing anything when a volume mounted on the VM is no longer listed, or is listed with another
   * configuration.
   */
  apply(run: Run, options: { refuseRemoval?: boolean } = {}): Promise<{ removed: string[] }> {
    return this.#serial(() => this.#apply(run, options));
  }

  async #apply(run: Run, { refuseRemoval = false }: { refuseRemoval?: boolean }): Promise<{ removed: string[] }> {
    const region = await this.opts.region();
    const volumes = await this.#list(region);
    const state = await readState(run);
    if (refuseRemoval) {
      const gone = Object.keys(state).filter(path => {
        const v = volumes.find(x => x.mountPath === path);
        return !v || keyOf(v, region, this.#source) !== state[path];
      });
      if (gone.length) throw new VolumesRemovedError(gone);
    }
    if (volumes.length) {
      const tool = await run('command -v mount.s3files');
      if (tool.exitCode !== 0) {
        throw new VolumeMountError(
          'mount.s3files is not installed in the MicroVM image: volumes need amazon-efs-utils 4.0.0 or later, with connection_mode = endpoint in /etc/amazon/efs/s3files-utils.conf (see the Storage section of the provider docs).',
        );
      }
    }
    await this.#writeCredentials(run);

    // The record is written after each change, so a mount that fails part way leaves it true for the next apply.
    const removed: string[] = [];
    for (const path of Object.keys(state)) {
      if (volumes.some(v => v.mountPath === path)) continue;
      await unmountAndForget(run, path);
      removed.push(path);
    }

    for (const v of volumes) await this.#mount(run, v, region, keyOf(v, region, this.#source));

    if (volumes.length) {
      // efs-utils' watchdog restarts a dead efs-proxy and renews its TLS certificate. efs-utils starts it through the
      // init system, which a MicroVM's sandboxd is not, so it is started here: once per VM, in its own session so it
      // outlives this command. The name is assembled in the shell so this command's own command line never contains it
      // (pgrep -f would find the shell running this, and never start the watchdog).
      const w = await run(
        // setsid -f exits 0 before the watchdog runs, so one that can't be found is checked for first.
        `w=amazon-efs-mount; pgrep -f "$w-watchdog" >/dev/null || ` +
          `{ command -v "$w-watchdog" >/dev/null || { echo "$w-watchdog not found" >&2; exit 127; }; ` +
          `setsid -f "$w-watchdog" >/dev/null 2>&1 </dev/null; }`,
      );
      // Without it a mount's TLS certificate is never renewed: failed, so the next call tries again.
      if (w.exitCode !== 0) {
        throw new VolumeMountError(
          `Could not start amazon-efs-mount-watchdog: ${w.stderr || w.stdout || `exit ${w.exitCode}`}`,
        );
      }
    }
    this.#count = volumes.length;
    this.#paths = volumes.map(v => v.mountPath);
    return { removed };
  }

  /**
   * Make one volume mounted as listed, in one command under the VM's volume lock, so another process sharing the VM
   * never sees it half done: a mount that answers and matches its entry is kept; one that doesn't answer (lost while
   * the VM was suspended), or was made with another configuration, or has no entry, is unmounted and its entry
   * removed; then the volume is mounted and recorded. A mount that cannot be recorded is undone: one the record left
   * out would never be unmounted, or refused, when its volume is removed.
   */
  async #mount(run: Run, v: LambdaMicrovmVolume, region: string, key: string): Promise<void> {
    const at = v.mountPath;
    const opts = [
      ...(v.accessPointId ? [`accesspoint=${v.accessPointId}`] : []),
      ...(this.opts.credentials ? [`awsprofile=${PROFILE}`] : []),
      `region=${v.region ?? region}`,
      ...(v.readOnly ? ['ro'] : []),
    ].join(',');
    const entry = entryFile(at);
    const tmp = `${STATE_DIR}/.${entryName(at)}.tmp.$$`;
    // SIGKILL: a stat blocked on a hard NFS mount ignores SIGTERM. `stale` on stdout is for the log.
    const command = locked(
      `if (${isMountPointCommand(at)}); then ` +
        `if ! timeout -s KILL ${STAT_MS / 1000} stat -c %i ${at}/. >/dev/null 2>&1; then echo stale; umount -l ${at}; ` +
        `elif [ "$(cat ${entry} 2>/dev/null)" = "${at} ${key}" ]; then exit ${KEPT}; ` +
        `else timeout -s KILL ${UMOUNT_MS / 1000} umount ${at} || umount -l ${at}; fi; fi; ` +
        `(${isMountPointCommand(at)}) && exit 1; rm -f ${entry} || exit ${NOT_RECORDED}; ` +
        `mkdir -p ${at} || exit 1; mount -t s3files -o ${opts} ${v.fileSystemId}:/ ${at} || exit $?; ` +
        `(${isMountPointCommand(at)}) || exit 1; ` +
        `{ mkdir -p ${STATE_DIR} && printf "%s\\n" "${at} ${key}" > ${tmp} && mv ${tmp} ${entry}; } ` +
        `|| { umount -l ${at}; exit ${NOT_RECORDED}; }`,
    );
    let error = '';
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const t0 = Date.now();
      const r = await run(command, { timeoutMs: TRY_MS * 2 });
      if (r.stdout.includes('stale')) this.opts.logger.debug(`Volume at ${at} did not answer; remounting`);
      if (r.exitCode === KEPT) return;
      if (r.exitCode === NOT_RECORDED) throw new VolumeMountError(`Could not record the volume mounted at ${at}`);
      if (r.exitCode === LOCK_TIMEOUT)
        throw new VolumeMountError(`Timed out waiting for the volume lock to mount ${at}`);
      if (r.exitCode === 0) {
        this.opts.logger.debug(`Mounted volume ${v.fileSystemId} at ${at}`, { attempt, ms: Date.now() - t0 });
        return;
      }
      error = (r.stderr || r.stdout.replace('stale', '')).trim().slice(-400) || `exit ${r.exitCode}`;
      this.opts.logger.debug(`Volume mount at ${at} failed`, { attempt, error });
      // More tries cannot change a refusal.
      if (/access denied/i.test(error)) break;
      if (attempt + 1 < TRIES) await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw new VolumeMountError(`Failed to mount S3 Files file system ${v.fileSystemId} at ${at}: ${error}`);
  }
}

/**
 * Exit codes of the locked commands (above any mount(8) exit code, which are 0 to 127): the mount was there and right,
 * so nothing changed; the record could not be changed (a mount that could not be recorded is undone); the lock was
 * not had in time (flock -E).
 */
const KEPT = 200;
const NOT_RECORDED = 201;
const LOCK_TIMEOUT = 202;
/** How long an unmount may take before the mount is lazily detached instead. */
const UMOUNT_MS = 30_000;

/**
 * A command run under the VM's volume lock, where the image has flock (util-linux); without it, unlocked. flock -o: the
 * daemons a mount starts (efs-proxy) must not inherit the lock, or it would be held for good. The command is passed
 * to `sh -c` in single quotes, so it has none of its own.
 */
const locked = (command: string) =>
  `if command -v flock >/dev/null; then l="flock -o -E ${LOCK_TIMEOUT} -w ${TRY_MS / 1000} ${LOCK_FILE}"; else l=; fi; $l sh -c '${command}'`;

/** A volume's entry file: its path, with `:` for `/` (paths are checked safe, so they hold no `:`). */
const entryName = (path: string) => path.replaceAll('/', ':');
const entryFile = (path: string) => `${STATE_DIR}/${entryName(path)}`;

async function readState(run: Run): Promise<Record<string, string>> {
  // No state directory, or an empty one, is a VM with no volumes; a read that fails is an error, not that.
  const r = await run(`d=${STATE_DIR}; [ -d "$d" ] || exit 0; set -- "$d"/*; [ -e "$1" ] || exit 0; cat "$@"`);
  if (r.exitCode !== 0) {
    throw new VolumeMountError(
      `Could not read which volumes are mounted: ${r.stderr || r.stdout || `exit ${r.exitCode}`}`,
    );
  }
  const out: Record<string, string> = {};
  for (const line of r.stdout.split('\n')) {
    const [path, key] = line.split(' ');
    if (path && key && SAFE_MOUNT_PATH.test(path)) out[path] = key;
  }
  return out;
}

/** Unmount a volume and remove its entry, in one command under the VM's volume lock. */
async function unmountAndForget(run: Run, at: string): Promise<void> {
  const r = await run(
    locked(
      `if (${isMountPointCommand(at)}); then timeout -s KILL ${UMOUNT_MS / 1000} umount ${at} || umount -l ${at} || exit 1; fi; ` +
        `rm -f ${entryFile(at)} || exit ${NOT_RECORDED}`,
    ),
    { timeoutMs: TRY_MS * 2 },
  );
  if (r.exitCode === LOCK_TIMEOUT) throw new VolumeMountError(`Timed out waiting for the volume lock to unmount ${at}`);
  if (r.exitCode !== 0)
    throw new VolumeMountError(`Could not unmount ${at}: ${r.stderr || r.stdout || `exit ${r.exitCode}`}`);
}
