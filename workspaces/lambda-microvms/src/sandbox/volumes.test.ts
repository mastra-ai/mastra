/**
 * S3 Files volumes against a scripted VM: the commands the sandbox would run, answered from a model of its mounts.
 * (The sandbox-level tests in mounts.test.ts run them for real, as root, with a stand-in for the mount helper.)
 */
import { describe, expect, it, vi } from 'vitest';
import type { VmCommandOptions, VmCommandResult } from './vm-command';
import { S3FilesVolumes, VolumeMountError, VolumesRemovedError } from './volumes';
import type { LambdaMicrovmVolume, LambdaMicrovmVolumeCredentials } from './volumes';

const quiet = { debug: () => {}, warn: () => {} };

/** A VM's mounts and files, and every command run in it. */
function fakeVm(
  opts: {
    tool?: boolean;
    refuse?: (cmd: string) => string | undefined;
    readOnlyRecord?: boolean;
    lockBusy?: boolean;
    stateUnreadable?: boolean;
    watchdogFails?: boolean;
  } = {},
) {
  const mounted = new Map<string, string>(); // path → mount command
  const stale = new Set<string>();
  const files = new Map<string, string>();
  /** The VM's record: entry file name → its content. */
  const record = new Map<string, string>();
  /** Every path a mount was made at, in order. */
  const made: string[] = [];
  const runs: { command: string; stdin?: string; raw: string }[] = [];
  const ok = (stdout = ''): VmCommandResult => ({ exitCode: 0, stdout, stderr: '' });
  const fail = (stderr = '', exitCode = 1): VmCommandResult => ({ exitCode, stdout: '', stderr });
  const run = async (raw: string, o: VmCommandOptions = {}): Promise<VmCommandResult> => {
    // A command under the VM's volume lock is answered as the commands it holds, and listed as its main one.
    const inner = raw.match(/^if command -v flock .* sh -c '(.*)'$/)?.[1];
    let m: RegExpMatchArray | null;
    if (inner) {
      if (opts.lockBusy) {
        runs.push({ command: 'lock busy', raw });
        return fail('', 202);
      }
      if ((m = inner.match(/mount -t s3files -o (\S+) (\S+):\/ (\S+) \|\| exit/))) {
        const at = m[3]!;
        const command = `mount -t s3files -o ${m[1]} ${m[2]}:/ ${at}`;
        const [, line, name] = inner.match(/printf "%s\\n" "([^"]+)" > \S+ && mv \S+ \/tmp\/\.mastra-volumes\/(\S+);/)!;
        let stdout = '';
        if (mounted.has(at)) {
          if (stale.delete(at)) {
            stdout = 'stale\n';
            mounted.delete(at);
          } else if (record.get(name!) === `${line}\n`) {
            runs.push({ command: `kept ${at}`, raw });
            return fail('', 200);
          } else mounted.delete(at);
        }
        record.delete(name!);
        runs.push({ command, raw });
        const refusal = opts.refuse?.(command);
        if (refusal) return { exitCode: 32, stdout, stderr: refusal };
        made.push(at);
        mounted.set(at, command);
        if (opts.readOnlyRecord) {
          // The record write fails: the mount stays unless the command's own rollback unmounts it.
          if (inner.includes(`|| { umount -l ${at}; exit 201; }`)) mounted.delete(at);
          return fail('', 201);
        }
        record.set(name!, `${line}\n`);
        return ok(stdout);
      }
      if (
        (m = inner.match(
          /^if \(.*\); then timeout -s KILL \d+ umount (\S+) \|\| umount -l \S+ \|\| exit 1; fi; rm -f \/tmp\/\.mastra-volumes\/(\S+) /,
        ))
      ) {
        runs.push({ command: `umount ${m[1]}`, raw });
        mounted.delete(m[1]!);
        stale.delete(m[1]!);
        record.delete(m[2]!);
        return ok();
      }
      throw new Error(`unexpected locked command: ${inner}`);
    }
    const command = raw;
    runs.push({ command, stdin: o.stdin, raw });
    if (command === 'command -v mount.s3files') return opts.tool === false ? fail() : ok('/sbin/mount.s3files\n');
    if (command.includes('/root/.aws/credentials')) {
      files.set('/root/.aws/credentials', o.stdin ?? '');
      return ok();
    }
    if (command.startsWith('d=/tmp/.mastra-volumes;'))
      return opts.stateUnreadable ? fail() : ok([...record.values()].join(''));
    if ((m = command.match(/\[ "\$mp" = (\S+) \]/))) return mounted.has(m[1]!) ? ok() : fail();
    if ((m = command.match(/^umount (?:-l )?'?([^']+)'?$/))) {
      mounted.delete(m[1]!);
      stale.delete(m[1]!);
      return ok();
    }
    if (command.startsWith('mkdir -p ')) return ok();
    if (command.startsWith('w=amazon-efs-mount;')) return opts.watchdogFails ? fail() : ok();
    throw new Error(`unexpected command: ${command}`);
  };
  return { run, runs, mounted, stale, files, record, made };
}

const volumes = (
  v: LambdaMicrovmVolume[] | (() => Promise<LambdaMicrovmVolume[]>),
  credentials?: LambdaMicrovmVolumeCredentials,
  idleMs = 300_000,
) => new S3FilesVolumes({ volumes: v, credentials, region: async () => 'us-east-1', idleMs, logger: quiet });

const workspace: LambdaMicrovmVolume = {
  fileSystemId: 'fs-0abc',
  accessPointId: 'fsap-0def',
  mountPath: '/mnt/workspace',
};
const datasets: LambdaMicrovmVolume = { fileSystemId: 'fs-0abc', mountPath: '/mnt/datasets', readOnly: true };
const creds = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret', sessionToken: 'token' };

describe('S3FilesVolumes', () => {
  it('keeps a removed volume path reserved until the apply has unmounted it', async () => {
    const vm = fakeVm();
    let list = [workspace];
    const v = volumes(async () => list);
    await v.apply(vm.run);
    expect(v.paths).toEqual(['/mnt/workspace']);
    list = [];
    // What a workspace mount would see while the apply is unmounting the removed volume.
    const seen: string[][] = [];
    const run: typeof vm.run = (raw, o) => {
      if (raw.includes('umount')) seen.push([...v.paths]);
      return vm.run(raw, o);
    };
    expect(await v.apply(run)).toEqual({ removed: ['/mnt/workspace'] });
    expect(seen.length).toBeGreaterThan(0);
    for (const paths of seen) expect(paths).toContain('/mnt/workspace');
    expect(v.paths).toEqual([]);
  });

  it('runs a workspace mount between volume applies, never during one', async () => {
    const vm = fakeVm();
    const v = volumes([workspace]);
    let release!: () => void;
    const held = new Promise<void>(r => (release = r));
    let first = true;
    const run: typeof vm.run = async (raw, o) => {
      if (first) {
        first = false;
        await held;
      }
      return vm.run(raw, o);
    };
    const events: string[] = [];
    const apply = v.apply(run).then(() => events.push('applied'));
    const mount = v.exclusive(async () => void events.push('mount'));
    await new Promise(r => setTimeout(r, 50));
    expect(events).toEqual([]);
    release();
    await Promise.all([apply, mount]);
    expect(events).toEqual(['applied', 'mount']);
  });

  it('applies the volumes as they were checked, though the caller changes its list during the apply', async () => {
    const vm = fakeVm();
    const listed = { ...workspace };
    const v = new S3FilesVolumes({
      volumes: async () => [listed],
      region: async () => 'us-east-1',
      idleMs: 300_000,
      logger: quiet,
      reserved: () => ['/mnt/bucket'],
    });
    // The caller moves its volume onto a workspace mount's path once the apply has checked the list.
    const run: typeof vm.run = (raw, o) => {
      listed.mountPath = '/mnt/bucket';
      return vm.run(raw, o);
    };
    await v.apply(run);
    expect([...vm.mounted.keys()]).toEqual(['/mnt/workspace']);
  });

  it('mounts each volume through the endpoint helper, with the credentials on stdin only', async () => {
    const vm = fakeVm();
    expect(await volumes([workspace, datasets], creds).apply(vm.run)).toEqual({ removed: [] });
    expect(vm.mounted.get('/mnt/workspace')).toBe(
      'mount -t s3files -o accesspoint=fsap-0def,awsprofile=mastra-volumes,region=us-east-1 fs-0abc:/ /mnt/workspace',
    );
    expect(vm.mounted.get('/mnt/datasets')).toBe(
      'mount -t s3files -o awsprofile=mastra-volumes,region=us-east-1,ro fs-0abc:/ /mnt/datasets',
    );
    expect(vm.files.get('/root/.aws/credentials')).toBe(
      '[mastra-volumes]\naws_access_key_id = AKIDEXAMPLE\naws_secret_access_key = secret\naws_session_token = token\n',
    );
    for (const r of vm.runs) expect(r.command).not.toMatch(/AKIDEXAMPLE|secret|token =/);
    // The watchdog is started once, by a command whose own command line pgrep -f cannot mistake for it.
    const watchdog = vm.runs.find(r => r.command.includes('setsid -f'));
    expect(watchdog?.command).not.toContain('amazon-efs-mount-watchdog');
    expect(watchdog?.command).toContain('setsid -f "$w-watchdog"');
  });

  it('mounts with the VM role when given no credentials', async () => {
    const vm = fakeVm();
    await volumes([workspace]).apply(vm.run);
    expect(vm.mounted.get('/mnt/workspace')).toBe(
      'mount -t s3files -o accesspoint=fsap-0def,region=us-east-1 fs-0abc:/ /mnt/workspace',
    );
    expect(vm.files.has('/root/.aws/credentials')).toBe(false);
  });

  it('leaves a live mount alone, remounts a stale one, and remounts one whose config changed', async () => {
    const vm = fakeVm();
    const list = [workspace, datasets];
    const v = volumes(async () => list);
    await v.apply(vm.run);
    const mounts = () => vm.runs.filter(r => r.command.startsWith('mount -t')).length;
    await v.apply(vm.run);
    expect(mounts()).toBe(2);
    vm.stale.add('/mnt/workspace');
    await v.apply(vm.run);
    expect(mounts()).toBe(3);
    expect(vm.made.filter(p => p === '/mnt/workspace')).toHaveLength(2);
    list[1] = { ...datasets, readOnly: false };
    await v.apply(vm.run);
    expect(mounts()).toBe(4);
    expect(vm.mounted.get('/mnt/datasets')).not.toMatch(/,ro /);
  });

  it('unmounts volumes no longer listed and returns their paths', async () => {
    const vm = fakeVm();
    let list = [workspace, datasets];
    const v = volumes(async () => list);
    await v.apply(vm.run);
    list = [workspace];
    expect(await v.apply(vm.run)).toEqual({ removed: ['/mnt/datasets'] });
    expect(vm.mounted.has('/mnt/datasets')).toBe(false);
    // A later sandbox on the same VM (another process) knows what was mounted from the VM's record.
    expect(await volumes([]).apply(vm.run)).toEqual({ removed: ['/mnt/workspace'] });
  });

  it('does not retry a refusal, and says which volume failed', async () => {
    const vm = fakeVm({ refuse: () => 'mount.s3files: access denied by the file system policy' });
    await expect(volumes([workspace]).apply(vm.run)).rejects.toThrow(
      /Failed to mount S3 Files file system fs-0abc at \/mnt\/workspace: .*access denied/,
    );
    expect(vm.runs.filter(r => r.command.startsWith('mount -t')).length).toBe(1);
  });

  it('retries another failure once', async () => {
    let n = 0;
    const vm = fakeVm({ refuse: () => (n++ === 0 ? 'Connection reset by peer' : undefined) });
    await volumes([workspace]).apply(vm.run);
    expect(n).toBe(2);
    expect(vm.mounted.has('/mnt/workspace')).toBe(true);
  });

  it('says what the image needs when the mount helper is missing', async () => {
    await expect(volumes([workspace]).apply(fakeVm({ tool: false }).run)).rejects.toThrow(/amazon-efs-utils 4\.0\.0/);
  });

  it('refuses a volume that shares, sits inside or holds a workspace mount path, and allows one beside it', async () => {
    for (const reservedPath of ['/mnt/workspace', '/mnt/workspace/data', '/mnt']) {
      const vm = fakeVm();
      const v = new S3FilesVolumes({
        volumes: async () => [workspace],
        region: async () => 'us-east-1',
        idleMs: 300_000,
        logger: quiet,
        reserved: () => [reservedPath],
      });
      await expect(v.apply(vm.run)).rejects.toThrow(`overlaps the workspace mount at ${reservedPath}`);
      expect(vm.mounted.size).toBe(0);
    }
    const beside = new S3FilesVolumes({
      volumes: [workspace],
      region: async () => 'us-east-1',
      idleMs: 300_000,
      logger: quiet,
      reserved: () => ['/mnt/workspace-other'],
    });
    expect(await beside.apply(fakeVm().run)).toEqual({ removed: [] });
  });

  it('keeps the applied volume paths when a volumes function later lists none, until the next apply', async () => {
    let list = [workspace];
    const v = new S3FilesVolumes({
      volumes: async () => list,
      region: async () => 'us-east-1',
      idleMs: 300_000,
      logger: quiet,
    });
    await v.apply(fakeVm().run);
    list = [];
    expect(await v.currentPaths()).toEqual([]);
    // Still mounted: a workspace mount there would be refused against it.
    expect(v.paths).toEqual(['/mnt/workspace']);
  });

  it('fails an apply when it cannot read which volumes are mounted, rather than take it as none', async () => {
    const vm = fakeVm({ stateUnreadable: true });
    await expect(volumes([]).apply(vm.run)).rejects.toThrow(/Could not read which volumes are mounted/);
  });

  it('fails an apply when the watchdog cannot be started, so the next call tries again', async () => {
    const vm = fakeVm({ watchdogFails: true });
    await expect(volumes([workspace]).apply(vm.run)).rejects.toThrow(/Could not start amazon-efs-mount-watchdog/);
  });

  it('refuses unsafe ids and paths before running anything', async () => {
    const vm = fakeVm();
    await expect(volumes([{ ...workspace, mountPath: '/mnt/$(reboot)' }]).apply(vm.run)).rejects.toBeInstanceOf(
      VolumeMountError,
    );
    await expect(volumes([{ ...workspace, mountPath: '/mnt/../etc' }]).apply(vm.run)).rejects.toBeInstanceOf(
      VolumeMountError,
    );
    await expect(volumes([{ ...workspace, fileSystemId: 'fs-1; rm' }]).apply(vm.run)).rejects.toBeInstanceOf(
      VolumeMountError,
    );
    await expect(volumes([workspace, { ...datasets, mountPath: '/mnt/workspace' }]).apply(vm.run)).rejects.toThrow(
      /Two volumes/,
    );
    // Either order: the parent would hide the child, or the child mount the parent's directory.
    for (const pair of [
      [{ ...datasets, mountPath: '/mnt/workspace/cache' }, workspace],
      [workspace, { ...datasets, mountPath: '/mnt/workspace/cache' }],
    ]) {
      await expect(volumes(pair).apply(vm.run)).rejects.toThrow(/overlap/);
    }
    // Not normalized: never equal to the kernel's mount table, so it would be mounted again at every apply.
    for (const mountPath of ['/mnt/workspace/', '/mnt//workspace', '/mnt/./workspace']) {
      await expect(volumes([{ ...workspace, mountPath }]).apply(vm.run)).rejects.toThrow(/Invalid mount path/);
    }
    expect(vm.runs).toEqual([]);
    // A shared prefix that isn't a parent is fine.
    await expect(
      volumes([workspace, { ...datasets, mountPath: '/mnt/workspace-2' }]).apply(vm.run),
    ).resolves.toBeDefined();
  });

  it('renews credentials before they could lapse while the VM idles', async () => {
    const vm = fakeVm();
    let calls = 0;
    const provider = async () => {
      calls++;
      return { ...creds, expiration: new Date(Date.now() + 60 * 60_000) };
    };
    const v = volumes([workspace], provider, 300_000);
    expect(v.renewDue).toBe(true);
    await v.apply(vm.run);
    expect(calls).toBe(1);
    // An hour's credentials, 5 minutes idle plus 5 minutes to the next reauthentication: renewed 50 minutes from now.
    expect(v.renewDue).toBe(false);
    await v.renew(vm.run);
    expect(calls).toBe(2);

    const fixed = volumes([workspace], creds);
    await fixed.apply(vm.run);
    expect(fixed.renewDue).toBe(false);
    expect(volumes([workspace]).renewDue).toBe(false);
  });

  it('renews credentials no later than the margin before they expire, even when they last under twice the margin', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const vm = fakeVm();
      // 15 minutes of credentials; 5 minutes idle plus 5 to the next reauthentication is a 10-minute margin.
      const v = volumes(
        [workspace],
        async () => ({ ...creds, expiration: new Date(Date.now() + 15 * 60_000) }),
        300_000,
      );
      await v.apply(vm.run);
      vi.setSystemTime(Date.now() + 4 * 60_000);
      expect(v.renewDue).toBe(false);
      // At 5 minutes the margin is all that is left: due then, not at the halfway point (7.5 minutes).
      vi.setSystemTime(Date.now() + 60_000);
      expect(v.renewDue).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses, before changing anything, to unmount a volume it no longer lists or lists with another configuration', async () => {
    const vm = fakeVm();
    await volumes([workspace, datasets], creds).apply(vm.run);
    const before = vm.runs.length;
    const credentials = vm.files.get('/root/.aws/credentials');
    const refused = (list: LambdaMicrovmVolume[]) =>
      volumes(list, { ...creds, accessKeyId: 'AKIDOTHER' }).apply(vm.run, { refuseRemoval: true });
    await expect(refused([workspace])).rejects.toEqual(new VolumesRemovedError(['/mnt/datasets']));
    await expect(refused([{ ...workspace, accessPointId: 'fsap-0aaa' }, datasets])).rejects.toMatchObject({
      paths: ['/mnt/workspace'],
    });
    await expect(refused([workspace, { ...datasets, readOnly: false }])).rejects.toMatchObject({
      paths: ['/mnt/datasets'],
    });
    expect(vm.runs.slice(before).every(r => r.command.startsWith('d=/tmp/.mastra-volumes;'))).toBe(true);
    expect(vm.files.get('/root/.aws/credentials')).toBe(credentials);
    expect([...vm.mounted.keys()]).toEqual(['/mnt/workspace', '/mnt/datasets']);
    // A list that only adds volumes is applied.
    await expect(refused([workspace, datasets, { fileSystemId: 'fs-0abc', mountPath: '/mnt/more' }])).resolves.toEqual({
      removed: [],
    });
  });

  it('records each mount as it is made, so one that fails part way leaves the record true', async () => {
    const vm = fakeVm({ refuse: cmd => (cmd.endsWith(' /mnt/datasets') ? 'access denied' : undefined) });
    await expect(volumes([workspace, datasets]).apply(vm.run)).rejects.toThrow(/mnt\/datasets/);
    expect([...vm.record.keys()]).toEqual([':mnt:workspace']);
    const mounts = () => vm.runs.filter(r => r.command.startsWith('mount -t')).length;
    const n = mounts();
    await volumes([workspace]).apply(vm.run);
    // The volume that was mounted is not mounted again.
    expect(mounts()).toBe(n);
  });

  it('applies one at a time, so two applies together mount each volume once', async () => {
    const vm = fakeVm();
    const v = volumes([workspace, datasets], creds);
    await Promise.all([v.apply(vm.run), v.apply(vm.run), v.renew(vm.run)]);
    expect(vm.runs.filter(r => r.command.startsWith('mount -t')).length).toBe(2);
    // Temporary files are the shell's own, so two writers never share one.
    for (const r of vm.runs.filter(x => x.command.includes('.tmp'))) expect(r.command).toContain('.tmp.$$');
  });

  it('mounts under the VM lock, and leaves a path another process mounted meanwhile to its record', async () => {
    const vm = fakeVm();
    // Two processes sharing the VM, each with its own sandbox: each volume is mounted once.
    await Promise.all([volumes([workspace, datasets]).apply(vm.run), volumes([workspace, datasets]).apply(vm.run)]);
    expect(vm.made.sort()).toEqual(['/mnt/datasets', '/mnt/workspace']);
    expect([...vm.record.keys()].sort()).toEqual([':mnt:datasets', ':mnt:workspace']);
    const mount = vm.runs.find(r => r.command.startsWith('mount -t'))!.raw;
    // flock -o: efs-proxy, which the mount starts, must not inherit the lock.
    expect(mount).toMatch(/flock -o -E 202 -w \d+ \/tmp\/\.mastra-volumes\.lock/);
    // The whole check (live, stale, recorded with this configuration) and the mount are one locked command.
    expect(mount).toMatch(/then exit 200; .*mount -t s3files/);
  });

  it('remounts and records a mount the record does not know, rather than keep one it could never refuse', async () => {
    const vm = fakeVm();
    vm.mounted.set('/mnt/workspace', 'mount by hand');
    await volumes([workspace]).apply(vm.run);
    expect(vm.made).toEqual(['/mnt/workspace']);
    expect(vm.record.get(':mnt:workspace')).toBe('/mnt/workspace fs-0abc|fsap-0def|rw|us-east-1|role\n');
  });

  it('remounts when the credentials move between the profile and the VM role, and not on a renewal', async () => {
    const vm = fakeVm();
    await volumes([workspace], creds).apply(vm.run);
    await volumes([workspace], { ...creds, secretAccessKey: 'renewed' }).apply(vm.run);
    expect(vm.made).toEqual(['/mnt/workspace']);
    await volumes([workspace]).apply(vm.run);
    expect(vm.made).toEqual(['/mnt/workspace', '/mnt/workspace']);
  });

  it('unmounts a removed volume and forgets it in one locked command', async () => {
    const vm = fakeVm();
    await volumes([workspace, datasets]).apply(vm.run);
    await volumes([workspace]).apply(vm.run);
    const unmount = vm.runs.find(r => r.command === 'umount /mnt/datasets')!.raw;
    expect(unmount).toMatch(/flock -o -E 202 .*umount \/mnt\/datasets.*rm -f \/tmp\/\.mastra-volumes\/:mnt:datasets/);
    expect([...vm.record.keys()]).toEqual([':mnt:workspace']);
  });

  it('fails the apply when the VM lock is not had in time, and changes nothing', async () => {
    const vm = fakeVm({ lockBusy: true });
    await expect(volumes([workspace]).apply(vm.run)).rejects.toThrow(
      /Timed out waiting for the volume lock to mount \/mnt\/workspace/,
    );
    expect(vm.mounted.size).toBe(0);
  });

  it('fails the apply when the record cannot be written, rather than leave a mount it would never unmount', async () => {
    const vm = fakeVm({ readOnlyRecord: true });
    await expect(volumes([workspace]).apply(vm.run)).rejects.toThrow(
      /Could not record the volume mounted at \/mnt\/workspace/,
    );
    // Undone: a mount the record leaves out would never be unmounted.
    expect(vm.mounted.size).toBe(0);
  });

  it('refuses credentials whose expiration is not a date, rather than never renewing them', async () => {
    const vm = fakeVm();
    await expect(volumes([workspace], { ...creds, expiration: new Date('soon') }).apply(vm.run)).rejects.toThrow(
      /invalid expiration/,
    );
    expect(vm.files.has('/root/.aws/credentials')).toBe(false);
  });
});
