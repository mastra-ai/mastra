/**
 * Mounting, end to end through the real sandboxd (run locally) and the fake control plane. The FUSE tools and the S3
 * Files mount helper are stand-ins on the VM's PATH that bind-mount a local directory where the bucket or file system
 * would be, so the sandbox's own steps (checks, markers, remounts after a suspend, volumes before onStart) run for real.
 * Binding needs root: those tests are skipped otherwise.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { WorkspaceFilesystem } from '@mastra/core/workspace';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createFakeLambdaMicrovms } from '../testing/fake-lambda-microvms';
import type { FakeLambdaMicrovms } from '../testing/fake-lambda-microvms';
import { VolumesRemovedError } from './volumes';
import { InMemoryMicrovmRegistry, LambdaMicrovmSandbox } from './index';
import type { LambdaMicrovmSandboxOptions } from './index';

const root = process.getuid?.() === 0;

let aws: FakeLambdaMicrovms;
let tmp: string;
let bin: string;
let remote: string;
let log: string;
const sandboxes: LambdaMicrovmSandbox[] = [];

const script = (name: string, body: string) => {
  fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
};

/** Stand-ins: each "remote" bucket or file system is a directory under `remote`; mounting binds it. */
function installTools({ s3fs = true } = {}) {
  if (s3fs) {
    script(
      's3fs',
      `echo "s3fs $*" >> ${log}
bucket="\${1%%:*}"; mkdir -p "${remote}/$bucket" && exec mount --bind "${remote}/$bucket" "$2"`,
    );
  }
  script('mount.s3files', 'exit 0');
  // Runs until the test ends, as the real one does, so a second start can find it.
  script('amazon-efs-mount-watchdog', `echo watchdog >> ${log}; while :; do sleep 1; done`);
  script(
    'mount',
    `if [ "$1" = -t ] && [ "$2" = s3files ]; then
  if [ -f "${tmp}/fail-mounts" ]; then n=$(cat "${tmp}/fail-mounts"); [ "$n" -le 1 ] && rm -f "${tmp}/fail-mounts" || echo $((n-1)) > "${tmp}/fail-mounts"; echo "mount.s3files: access denied" >&2; exit 32; fi
  echo "mount $*" >> ${log}
  fs="\${5%%:*}"; mkdir -p "${remote}/$fs" && /bin/mount --bind "${remote}/$fs" "$6" || exit $?
  # The record can't be written after this mount (its directory is a file now): the apply must undo the mount itself.
  if [ -f "${tmp}/break-record" ]; then rm -rf /tmp/.mastra-volumes; : > /tmp/.mastra-volumes; fi
  exit 0
fi
exec /bin/mount "$@"`,
  );
}

const fakeFs = (config: Record<string, unknown>): WorkspaceFilesystem =>
  ({ id: 'fs-1', name: 'TestFS', provider: 's3', status: 'ready', getMountConfig: () => config }) as never;

const make = (o: Partial<LambdaMicrovmSandboxOptions> = {}) => {
  const s = new LambdaMicrovmSandbox({
    id: 'sandbox-1',
    image: 'img',
    client: aws.client,
    registry: new InMemoryMicrovmRegistry(),
    workingDirectory: tmp,
    ...o,
  });
  sandboxes.push(s);
  return s;
};

const sh = async (s: LambdaMicrovmSandbox, command: string) => (await s.executeCommand!(command)).stdout.trim();
const logLines = (prefix: string) =>
  (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '').split('\n').filter(l => l.startsWith(prefix));

// Volume credentials go to root's AWS credentials file (the fake runs every VM on this host): it is put back as it was.
const AWS_CREDENTIALS = '/root/.aws/credentials';
let savedCredentials: { content: Buffer; mode: number } | undefined;
beforeAll(() => {
  if (!root || !fs.existsSync(AWS_CREDENTIALS)) return;
  savedCredentials = { content: fs.readFileSync(AWS_CREDENTIALS), mode: fs.statSync(AWS_CREDENTIALS).mode & 0o777 };
});
afterAll(() => {
  if (!root) return;
  if (savedCredentials) {
    fs.writeFileSync(AWS_CREDENTIALS, savedCredentials.content);
    fs.chmodSync(AWS_CREDENTIALS, savedCredentials.mode);
  } else fs.rmSync(AWS_CREDENTIALS, { force: true });
});

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mounts-'));
  bin = path.join(tmp, 'bin');
  remote = path.join(tmp, 'remote');
  log = path.join(tmp, 'tools.log');
  fs.mkdirSync(bin);
  fs.mkdirSync(remote);
  aws = createFakeLambdaMicrovms({ env: { PATH: `${bin}:${process.env.PATH}` } });
});

afterEach(async () => {
  for (const s of sandboxes.splice(0)) {
    for (const pid of [...s.processes['_tracked'].keys()]) s.processes.release(pid);
  }
  // Whatever a test left mounted under its directory, before the directory goes.
  for (const line of fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').reverse()) {
    const at = line.split(' ')[4];
    if (at?.startsWith(tmp)) spawnSync('umount', ['-l', at]);
  }
  spawnSync('pkill', ['-f', `${bin}/amazon-efs-mount-watchdog`]);
  await aws.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync('/tmp/.mastra-volumes', { recursive: true, force: true });
});

describe('portable mounts (FUSE)', () => {
  it('reports a mount unavailable, not failed, when the image lacks the FUSE tool', async () => {
    const sandbox = make();
    const at = path.join(tmp, 's3');
    sandbox.mounts.add({ [at]: fakeFs({ type: 's3', bucket: 'my-bucket', region: 'eu-west-1' }) });
    await sandbox.start();
    if (spawnSync('sh', ['-c', 'command -v s3fs']).status === 0) return; // a host with the real tool can't show this
    const entry = sandbox.mounts.get(at);
    expect(entry?.state).toBe('unavailable');
    expect(entry?.error).toMatch(/s3fs is not installed in the MicroVM image.*additionalOsCapabilities/);
    expect(fs.existsSync(at)).toBe(false);
  });

  it.skipIf(!root)('mounts an S3 bucket with s3fs, and the VM sees its files', async () => {
    installTools();
    fs.mkdirSync(path.join(remote, 'my-bucket'));
    fs.writeFileSync(path.join(remote, 'my-bucket', 'hello.txt'), 'from s3');
    const sandbox = make();
    const at = path.join(tmp, 'data');
    sandbox.mounts.add({ [at]: fakeFs({ type: 's3', bucket: 'my-bucket', region: 'eu-west-1', readOnly: true }) });
    await sandbox.start();
    expect(sandbox.mounts.get(at)?.state).toBe('mounted');
    expect(await sh(sandbox, `cat ${at}/hello.txt`)).toBe('from s3');
    const [line] = logLines('s3fs');
    expect(line).toContain(`s3fs my-bucket ${at} -o public_bucket=1 -o allow_other -o uid=`);
    expect(line).toContain('-o url=https://s3.eu-west-1.amazonaws.com -o endpoint=eu-west-1 -o ro');
    expect(sandbox.getInstructions()).toContain('1 filesystem(s) mounted via FUSE.');
    expect((await sandbox.getInfo()).mounts).toEqual([{ path: at, filesystem: 's3' }]);
  });

  it.skipIf(!root)('keeps a live mount across a suspend, and mounts again one that was lost', async () => {
    installTools();
    const sandbox = make();
    const at = path.join(tmp, 'data');
    sandbox.mounts.add({ [at]: fakeFs({ type: 's3', bucket: 'b-1', region: 'eu-west-1' }) });
    await sandbox.start();
    await sandbox._stop();
    await sandbox.start();
    expect(logLines('s3fs')).toHaveLength(1);
    expect(sandbox.mounts.get(at)?.state).toBe('mounted');

    await sh(sandbox, `umount ${at}`);
    await aws.suspendFromOutside(sandbox.microvmId!);
    await sandbox._stop();
    await sandbox.start();
    expect(logLines('s3fs')).toHaveLength(2);
    expect(sandbox.mounts.get(at)?.state).toBe('mounted');
  });

  it.skipIf(!root)('mounts again, before the call goes on, a mount lost while the VM was suspended', async () => {
    installTools();
    fs.mkdirSync(path.join(remote, 'b-1'));
    fs.writeFileSync(path.join(remote, 'b-1', 'hello.txt'), 'from s3');
    const sandbox = make();
    const at = path.join(tmp, 'data');
    sandbox.mounts.add({ [at]: fakeFs({ type: 's3', bucket: 'b-1', region: 'eu-west-1' }) });
    await sandbox.start();
    await sh(sandbox, `umount ${at}`);
    // As the idle policy does: the next call resumes the VM itself, without a start.
    await aws.suspendFromOutside(sandbox.microvmId!);
    expect(await sh(sandbox, `cat ${at}/hello.txt`)).toBe('from s3');
    expect(logLines('s3fs')).toHaveLength(2);
    expect(sandbox.mounts.get(at)?.state).toBe('mounted');
  });

  it.skipIf(!root)('fails calls while a mount lost at a resume cannot be mounted again, then mounts it', async () => {
    installTools();
    fs.mkdirSync(path.join(remote, 'b-1'));
    fs.writeFileSync(path.join(remote, 'b-1', 'hello.txt'), 'from s3');
    const sandbox = make();
    const at = path.join(tmp, 'data');
    sandbox.mounts.add({ [at]: fakeFs({ type: 's3', bucket: 'b-1', region: 'eu-west-1' }) });
    await sandbox.start();
    await sh(sandbox, `umount ${at}`);
    // The bucket can't be reached while the VM is suspended, nor when the next call resumes it.
    script('s3fs', `echo "s3fs $*" >> ${log}; echo 's3fs: bucket unreachable' >&2; exit 1`);
    await aws.suspendFromOutside(sandbox.microvmId!);
    await expect(sh(sandbox, `echo local > ${at}/written.txt`)).rejects.toThrow(/could not mount .* again/);
    await expect(sh(sandbox, 'true')).rejects.toThrow(/could not mount .* again/);
    // Nothing reached the VM's own directory where the bucket should be.
    expect(fs.existsSync(path.join(at, 'written.txt'))).toBe(false);
    installTools();
    expect(await sh(sandbox, `cat ${at}/hello.txt`)).toBe('from s3');
    expect(sandbox.mounts.get(at)?.state).toBe('mounted');
  });

  it.skipIf(!root)("keeps another sandbox's live mount and its marker when a start reconciles", async () => {
    // The fake runs every VM's commands on this host, so every VM shares the marker directory, as two sandboxes in one
    // VM would. A start that reconciles must leave a mount that is still there to its owner.
    installTools();
    const owner = make();
    const at = path.join(tmp, 'data');
    owner.mounts.add({ [at]: fakeFs({ type: 's3', bucket: 'b-1', region: 'eu-west-1' }) });
    await owner.start();
    const other = make({ id: 'sandbox-2' });
    await other.start();
    await other._stop();
    await other.start(); // connected: reconciles, with no mounts of its own
    await owner._stop();
    await owner.start();
    expect(logLines('s3fs')).toHaveLength(1);
    expect(owner.mounts.get(at)?.state).toBe('mounted');
  });

  it.skipIf(!root)('tracks a matching mount that a direct mount() finds in place, so a resume checks it', async () => {
    installTools();
    const at = path.join(tmp, 'data');
    const config = { type: 's3', bucket: 'b-1', region: 'eu-west-1' };
    const owner = make();
    owner.mounts.add({ [at]: fakeFs(config) });
    await owner.start();
    // Another instance for the same id mounts the same thing directly: it finds the mount in place and keeps it.
    const later = make();
    await later.start();
    expect(await later.mount(fakeFs(config), at)).toEqual({ success: true, mountPath: at });
    expect(logLines('s3fs')).toHaveLength(1);
    expect(later.mounts.get(at)?.state).toBe('mounted');
  });

  it.skipIf(!root)('refuses to hide files under a non-empty directory', async () => {
    installTools();
    const at = path.join(tmp, 'data');
    fs.mkdirSync(at);
    fs.writeFileSync(path.join(at, 'mine.txt'), 'x');
    const sandbox = make();
    sandbox.mounts.add({ [at]: fakeFs({ type: 's3', bucket: 'b-1', region: 'eu-west-1' }) });
    await sandbox.start();
    expect(sandbox.mounts.get(at)).toMatchObject({ state: 'error', error: expect.stringMatching(/not empty/) });
  });

  it.skipIf(!root)('unmounts on request and removes the directory', async () => {
    installTools();
    const sandbox = make();
    const at = path.join(tmp, 'data');
    sandbox.mounts.add({ [at]: fakeFs({ type: 's3', bucket: 'b-1', region: 'eu-west-1' }) });
    await sandbox.start();
    await sandbox.unmount(at);
    expect(sandbox.mounts.get(at)).toBeUndefined();
    expect(fs.existsSync(at)).toBe(false);
  });
});

describe('S3 Files volumes', () => {
  it.skipIf(!root)('mounts volumes before onStart, and again on every start', async () => {
    installTools();
    fs.mkdirSync(path.join(remote, 'fs-0abc'));
    fs.writeFileSync(path.join(remote, 'fs-0abc', 'notes.md'), 'shared');
    const at = path.join(tmp, 'workspace');
    let seen = '';
    const sandbox = make({
      volumes: [{ fileSystemId: 'fs-0abc', accessPointId: 'fsap-0def', mountPath: at }],
      onStart: async ({ sandbox: s }) => {
        seen = (await s.executeCommand!(`cat ${at}/notes.md`)).stdout;
      },
    });
    await sandbox.start();
    expect(seen).toBe('shared');
    expect(logLines('mount')).toEqual([`mount -t s3files -o accesspoint=fsap-0def,region=us-east-1 fs-0abc:/ ${at}`]);
    expect(sandbox.getInstructions()).toContain('1 volume(s) attached.');

    // A suspend that leaves it mounted: nothing to do. One that lost it: mounted again before onStart.
    await sandbox._stop();
    await sandbox.start();
    expect(logLines('mount')).toHaveLength(1);
    await sh(sandbox, `umount ${at}`);
    await sandbox._stop();
    seen = '';
    await sandbox.start();
    expect(seen).toBe('shared');
    expect(logLines('mount')).toHaveLength(2);
    // One watchdog for the VM, started at the first start and found running at the others.
    expect(logLines('watchdog')).toHaveLength(1);
  });

  it.skipIf(!root)('refreshVolumes mounts new volumes and unmounts removed ones', async () => {
    installTools();
    const a = path.join(tmp, 'a');
    const b = path.join(tmp, 'b');
    let list = [{ fileSystemId: 'fs-0aaa', mountPath: a }];
    const sandbox = make({ volumes: async () => list });
    await sandbox.start();
    list = [...list, { fileSystemId: 'fs-0bbb', mountPath: b }];
    expect(await sandbox.refreshVolumes()).toEqual({ removed: [] });
    expect(await sh(sandbox, `grep -c ' ${tmp}/[ab] ' /proc/self/mountinfo`)).toBe('2');
    list = [{ fileSystemId: 'fs-0bbb', mountPath: b }];
    expect(await sandbox.refreshVolumes()).toEqual({ removed: [a] });
    expect(await sh(sandbox, `grep -c ' ${tmp}/[ab] ' /proc/self/mountinfo`)).toBe('1');
  });

  it.skipIf(!root)('refreshVolumes reports what the check after its own resume unmounted too', async () => {
    installTools();
    const a = path.join(tmp, 'a');
    const b = path.join(tmp, 'b');
    const both = [
      { fileSystemId: 'fs-0aaa', mountPath: a },
      { fileSystemId: 'fs-0bbb', mountPath: b },
    ];
    // Listed at the start, then for the refresh's apply (whose command resumes the VM), then for the check after it.
    const lists = [both, [both[1]!], []];
    const sandbox = make({ volumes: async () => lists.shift() ?? [] });
    await sandbox.start();
    await aws.suspendFromOutside(sandbox.microvmId!);
    expect(await sandbox.refreshVolumes()).toEqual({ removed: [a, b] });
    expect(await sh(sandbox, `grep -c ' ${tmp}/[ab] ' /proc/self/mountinfo || true`)).toBe('0');
  });

  it('fails the start when a volume cannot be mounted', async () => {
    // No mount helper on this PATH (unless the host has one): the start says what the image needs.
    if (fs.existsSync('/sbin/mount.s3files') || fs.existsSync('/usr/sbin/mount.s3files')) return;
    const sandbox = make({ volumes: [{ fileSystemId: 'fs-0abc', mountPath: path.join(tmp, 'w') }] });
    await expect(sandbox.start()).rejects.toThrow(/mount\.s3files is not installed/);
    expect(sandbox.status).toBe('error');
  });

  it.skipIf(!root)(
    'mounts a volume again before the call that found the VM suspended, and a lost one is back for it',
    async () => {
      installTools();
      fs.mkdirSync(path.join(remote, 'fs-0abc'));
      fs.writeFileSync(path.join(remote, 'fs-0abc', 'notes.md'), 'shared');
      const at = path.join(tmp, 'workspace');
      const sandbox = make({ volumes: [{ fileSystemId: 'fs-0abc', mountPath: at }] });
      await sandbox.start();
      // The suspend lost the mount (its tunnel did not come back): the next call, which resumes the VM, finds it again.
      await sh(sandbox, `umount ${at}`);
      await aws.suspendFromOutside(sandbox.microvmId!);
      expect(sandbox.status).toBe('running');
      expect(await sh(sandbox, `cat ${at}/notes.md`)).toBe('shared');
      expect(aws.calls).toContain('ResumeMicrovm');
      expect(logLines('mount')).toHaveLength(2);
    },
  );

  it.skipIf(!root)(
    'a call that resumes the VM while the credentials are due renews them and remounts, without waiting on itself',
    async () => {
      installTools();
      fs.mkdirSync(path.join(remote, 'fs-0abc'));
      fs.writeFileSync(path.join(remote, 'fs-0abc', 'notes.md'), 'shared');
      const at = path.join(tmp, 'workspace');
      let issued = 0;
      // Credentials that are due for renewal a second after each issue.
      const volumeCredentials = async () => (
        issued++,
        { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 's', expiration: new Date(Date.now() + 2_000) }
      );
      const sandbox = make({ volumes: [{ fileSystemId: 'fs-0abc', mountPath: at }], volumeCredentials });
      await sandbox.start();
      await sh(sandbox, `umount ${at}`);
      await aws.suspendFromOutside(sandbox.microvmId!);
      await new Promise(resolve => setTimeout(resolve, 1_100));
      // The renewal's own command resumes the VM: the call then remounts before it runs.
      expect(await sh(sandbox, `cat ${at}/notes.md`)).toBe('shared');
      expect(issued).toBeGreaterThanOrEqual(3);
    },
    20_000,
  );

  it.skipIf(!root)(
    'a renewal that resumes the VM checks the bucket mounts too, before the call writes there',
    async () => {
      installTools();
      fs.mkdirSync(path.join(remote, 'b-1'));
      const at = path.join(tmp, 'data');
      const volume = { fileSystemId: 'fs-0abc', mountPath: path.join(tmp, 'workspace') };
      // Credentials that are due for renewal a second after each issue.
      const volumeCredentials = async () => ({
        accessKeyId: 'AKIDEXAMPLE',
        secretAccessKey: 's',
        expiration: new Date(Date.now() + 2_000),
      });
      const sandbox = make({ volumes: [volume], volumeCredentials });
      sandbox.mounts.add({ [at]: fakeFs({ type: 's3', bucket: 'b-1', region: 'eu-west-1' }) });
      await sandbox.start();
      // The suspend lost the bucket mount; the renewal's own command is the one that resumes the VM.
      await sh(sandbox, `umount ${at}`);
      await aws.suspendFromOutside(sandbox.microvmId!);
      await new Promise(resolve => setTimeout(resolve, 1_100));
      await sh(sandbox, `echo shared > ${at}/written.txt`);
      expect(fs.readFileSync(path.join(remote, 'b-1', 'written.txt'), 'utf8')).toBe('shared\n');
    },
    20_000,
  );

  it.skipIf(!root)('calls that find the VM suspended together all wait for the remount', async () => {
    installTools();
    fs.mkdirSync(path.join(remote, 'fs-0abc'));
    fs.writeFileSync(path.join(remote, 'fs-0abc', 'notes.md'), 'shared');
    const at = path.join(tmp, 'workspace');
    const sandbox = make({ volumes: [{ fileSystemId: 'fs-0abc', mountPath: at }] });
    await sandbox.start();
    await sh(sandbox, `umount ${at}`);
    await aws.suspendFromOutside(sandbox.microvmId!);
    const reads = await Promise.all([1, 2, 3].map(() => sh(sandbox, `cat ${at}/notes.md`)));
    expect(reads).toEqual(['shared', 'shared', 'shared']);
    expect(logLines('mount')).toHaveLength(2);
  });

  it.skipIf(!root)(
    'a call made while a resume applies the volumes waits for the bucket mount too, and writes to the bucket',
    async () => {
      installTools();
      fs.mkdirSync(path.join(remote, 'b-1'));
      const at = path.join(tmp, 'data');
      const volume = { fileSystemId: 'fs-0abc', mountPath: path.join(tmp, 'workspace') };
      // The volume list is read slowly at the resume, as a host's lookup can be: a second call comes meanwhile.
      let hold: Promise<void> | undefined;
      let reading: () => void = () => {};
      const sandbox = make({ volumes: async () => (reading(), await hold, [volume]) });
      sandbox.mounts.add({ [at]: fakeFs({ type: 's3', bucket: 'b-1', region: 'eu-west-1' }) });
      await sandbox.start();
      await sh(sandbox, `umount ${at}`);
      await aws.suspendFromOutside(sandbox.microvmId!);
      let release!: () => void;
      hold = new Promise(resolve => (release = resolve));
      const read = new Promise<void>(resolve => (reading = resolve));
      const first = sh(sandbox, 'true');
      await read;
      const second = sh(sandbox, `echo shared > ${at}/written.txt`);
      await new Promise(resolve => setTimeout(resolve, 50));
      release();
      await Promise.all([first, second]);
      expect(fs.readFileSync(path.join(remote, 'b-1', 'written.txt'), 'utf8')).toBe('shared\n');
    },
  );

  it.skipIf(!root)(
    'with replaceVmOnVolumeRemoval, a resume that finds a volume no longer listed ends the VM',
    async () => {
      installTools();
      const a = path.join(tmp, 'a');
      let list = [{ fileSystemId: 'fs-0aaa', mountPath: a }];
      const sandbox = make({ replaceVmOnVolumeRemoval: true, volumes: async () => list });
      await sandbox.start();
      const old = sandbox.microvmId!;
      list = [];
      await aws.suspendFromOutside(old);
      await expect(sh(sandbox, 'true')).rejects.toBeInstanceOf(VolumesRemovedError);
      expect(aws.vm(old).state).toBe('TERMINATED');
      // The next call starts a new VM, with nothing mounted.
      expect(await sh(sandbox, `grep -c ' ${a} ' /proc/self/mountinfo || true`)).toBe('0');
      expect(sandbox.microvmId).not.toBe(old);
    },
  );

  it.skipIf(!root)('undoes a volume mount whose record cannot be written, so none is left unrecorded', async () => {
    installTools();
    const at = path.join(tmp, 'w');
    fs.writeFileSync(path.join(tmp, 'break-record'), '');
    const sandbox = make({ volumes: [{ fileSystemId: 'fs-0abc', mountPath: at }] });
    await expect(sandbox.start()).rejects.toThrow(/Could not record the volume mounted at/);
    expect(fs.readFileSync('/proc/self/mountinfo', 'utf8')).not.toContain(` ${at} `);
  });

  it.skipIf(!root)('tries a volume that failed to mount again at the next call', async () => {
    installTools();
    const a = path.join(tmp, 'a');
    let list: { fileSystemId: string; mountPath: string }[] = [];
    const sandbox = make({ volumes: async () => list });
    await sandbox.start();
    list = [{ fileSystemId: 'fs-0aaa', mountPath: a }];
    fs.writeFileSync(path.join(tmp, 'fail-mounts'), '1'); // a refusal is not tried twice
    await expect(sandbox.refreshVolumes()).rejects.toThrow(/access denied/);
    expect(await sh(sandbox, `grep -c ' ${a} ' /proc/self/mountinfo || true`)).toBe('1');
    expect(logLines('mount')).toHaveLength(1);
  });

  it.skipIf(!root)('a refreshVolumes after a failed one applies the volumes once', async () => {
    installTools();
    const a = path.join(tmp, 'a');
    let list: { fileSystemId: string; mountPath: string }[] = [];
    let reads = 0;
    const sandbox = make({ volumes: async () => (reads++, list) });
    await sandbox.start();
    list = [{ fileSystemId: 'fs-0aaa', mountPath: a }];
    fs.writeFileSync(path.join(tmp, 'fail-mounts'), '1');
    await expect(sandbox.refreshVolumes()).rejects.toThrow(/access denied/);
    const before = reads;
    expect(await sandbox.refreshVolumes()).toEqual({ removed: [] });
    expect(reads - before).toBe(1);
    expect(logLines('mount')).toHaveLength(1);
  });

  it.skipIf(!root)(
    'with replaceVmOnVolumeRemoval, a start that finds a volume no longer listed ends the VM',
    async () => {
      installTools();
      const registry = new InMemoryMicrovmRegistry();
      const a = path.join(tmp, 'a');
      const b = path.join(tmp, 'b');
      const first = make({
        registry,
        volumes: [
          { fileSystemId: 'fs-0aaa', mountPath: a },
          { fileSystemId: 'fs-0bbb', mountPath: b },
        ],
      });
      await first.start();
      const old = first.microvmId!;
      // Another process (a later session) for the same id, which no longer lists b.
      const later = make({
        registry,
        replaceVmOnVolumeRemoval: true,
        volumes: [{ fileSystemId: 'fs-0aaa', mountPath: a }],
      });
      expect((await later.start()).outcome).toBe('created');
      expect(later.microvmId).not.toBe(old);
      expect(aws.vm(old).state).toBe('TERMINATED');
      expect(await sh(later, `grep -c ' ${tmp}/[ab] ' /proc/self/mountinfo`)).toBe('1');

      // Without the option the volume is unmounted and the VM kept.
      const kept = make({ registry, volumes: [] });
      expect((await kept.start()).outcome).toBe('connected');
      expect(kept.microvmId).toBe(later.microvmId);
    },
  );
});
