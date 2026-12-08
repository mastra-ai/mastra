import { describe, expect, it } from 'vitest';
import type { VmCommandOptions, VmCommandResult } from '../vm-command';
import { mountS3 } from './s3';
import { MountToolMissingError } from './types';

const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

function ctx(answer: (command: string) => Partial<VmCommandResult> = () => ({})) {
  const runs: { command: string; stdin?: string }[] = [];
  const run = async (command: string, o: VmCommandOptions = {}): Promise<VmCommandResult> => {
    runs.push({ command, stdin: o.stdin });
    if (command === 'id -u && id -g') return { exitCode: 0, stdout: '0\n0\n', stderr: '' };
    return { exitCode: 0, stdout: '', stderr: '', ...answer(command) };
  };
  return { run, runs, logger: quiet };
}

describe('mountS3', () => {
  it('passes session credentials through a 0600 file on stdin, never on a command line, and removes it', async () => {
    const c = ctx();
    await mountS3(
      '/data',
      {
        type: 's3',
        bucket: 'my-bucket',
        region: 'eu-west-1',
        accessKeyId: 'AKID',
        secretAccessKey: 'SECRET',
        sessionToken: 'TOKEN',
      },
      c,
    );
    const write = c.runs.find(r => r.stdin);
    expect(write?.command).toMatch(/^umask 077 && rm -f \/tmp\/\.passwd-s3fs-[0-9a-f]{8} && cat > /);
    expect(write?.stdin).toMatch(/^export AWS_SESSION_TOKEN='?TOKEN'?$/m);
    const mount = c.runs.find(r => r.command.startsWith('sh -c'))!;
    expect(mount.command).toContain('use_session_token');
    for (const r of c.runs) expect(r.command).not.toMatch(/AKID|SECRET|TOKEN/);
    // Removed once the mount command has run.
    const removed = c.runs.findIndex(r => /^rm -f \/tmp\/\.passwd-s3fs-/.test(r.command));
    expect(removed).toBeGreaterThan(c.runs.indexOf(mount));
  });

  it("uses the bucket's regional S3 endpoint, and a custom endpoint when given one", async () => {
    const c = ctx();
    await mountS3('/data', { type: 's3', bucket: 'my-bucket', region: 'eu-west-1' }, c);
    expect(c.runs.find(r => r.command.startsWith('s3fs'))?.command).toContain(
      '-o url=https://s3.eu-west-1.amazonaws.com -o endpoint=eu-west-1',
    );
    const cn = ctx();
    await mountS3('/data', { type: 's3', bucket: 'my-bucket', region: 'cn-north-1' }, cn);
    expect(cn.runs.find(r => r.command.startsWith('s3fs'))?.command).toContain(
      'url=https://s3.cn-north-1.amazonaws.com.cn',
    );
    const minio = ctx();
    await mountS3(
      '/data',
      {
        type: 's3',
        bucket: 'my-bucket',
        region: 'us-east-1',
        endpoint: 'http://minio:9000/',
        accessKeyId: 'a',
        secretAccessKey: 's',
      },
      minio,
    );
    const cmd = minio.runs.find(r => r.command.startsWith('s3fs'))!.command;
    expect(cmd).toContain('url=http://minio:9000 ');
    expect(cmd).not.toContain('amazonaws');
  });

  it('mounts a prefix with compat_dir, so one with no folder marker mounts, and the whole bucket without it', async () => {
    // s3fs 1.95 exits at startup when it finds no `prefix/` object: an empty prefix, or one @mastra/s3 wrote to.
    const prefixed = ctx();
    await mountS3('/data', { type: 's3', bucket: 'my-bucket', region: 'eu-west-1', prefix: '/team/a/' }, prefixed);
    const cmd = prefixed.runs.find(r => r.command.startsWith('s3fs'))!.command;
    expect(cmd).toMatch(/^s3fs my-bucket:\/team\/a \/data /);
    expect(cmd).toContain('-o compat_dir');
    const whole = ctx();
    await mountS3('/data', { type: 's3', bucket: 'my-bucket', region: 'eu-west-1' }, whole);
    expect(whole.runs.find(r => r.command.startsWith('s3fs'))!.command).not.toContain('compat_dir');
  });

  it('fails a mount whose s3fs daemon exits after mounting, though the mount point is still listed', async () => {
    // As on a real MicroVM: s3fs returns 0, the mount point shows in mountinfo, then the daemon's startup check fails
    // and it exits, so the first listing aborts.
    const c = ctx(cmd =>
      cmd.startsWith('ls -A ')
        ? { exitCode: 2, stderr: "ls: reading directory '/data': Software caused connection abort\n" }
        : {},
    );
    await expect(mountS3('/data', { type: 's3', bucket: 'my-bucket', region: 'eu-west-1' }, c)).rejects.toThrow(
      /s3fs mounted \/data, but listing it failed \(ls: reading directory '\/data': Software caused connection abort\)/,
    );
    // The listing runs before the mountinfo check, which would pass, so it is what reports the failure.
    const listed = c.runs.findIndex(r => r.command.startsWith('ls -A '));
    const mount = c.runs.findIndex(r => r.command.startsWith('s3fs'));
    expect(listed).toBeGreaterThan(mount);
    expect(c.runs.slice(listed).some(r => r.command.includes('/proc/self/mountinfo'))).toBe(false);
  });

  it('fails when s3fs exits 0 but nothing was mounted', async () => {
    const c = ctx(cmd => (cmd.includes('/proc/self/mountinfo') ? { exitCode: 1 } : {}));
    await expect(mountS3('/data', { type: 's3', bucket: 'my-bucket', region: 'eu-west-1' }, c)).rejects.toThrow(
      /s3fs returned exit 0 but \/data is not a mountpoint/,
    );
  });

  it('reports a missing s3fs as a missing tool', async () => {
    const c = ctx(cmd => (cmd === 'command -v s3fs' ? { exitCode: 1 } : {}));
    await expect(mountS3('/data', { type: 's3', bucket: 'my-bucket', region: 'eu-west-1' }, c)).rejects.toBeInstanceOf(
      MountToolMissingError,
    );
  });
});
