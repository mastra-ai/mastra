import { describe, expect, it } from 'vitest';
import { localExec } from '../editor/exec.js';
import { formatBytes, parseStats, readStats, StatsHistory } from './sandbox-stats.js';

// What the script printed in a Debian container, two seconds apart.
const linux = (ticks: string, net: string) => `dir=/workspace
cpus=4
cpu_ticks=${ticks}
mem=8319410176 6075990016
disk=977843695616 78190272512 /
load=3.82 4.18 4.22
uptime=40143.34
net=${net}
processes=31
top=12.5 204800 node
top=0.3 4096 sshd: user@pts/0
`;

describe('sandbox stats', () => {
  it('works out CPU use and network rates between two Linux readings', () => {
    const history = new StatsHistory();
    history.add(parseStats(linux('1000 800', '1000 500'), 0));
    expect(history.cpu).toEqual([null]);
    history.add(parseStats(linux('1400 1100', '5096 2548'), 2000));
    // 400 ticks passed, 300 of them idle.
    expect(history.cpu.at(-1)).toBeCloseTo(0.25);
    expect(history.rx.at(-1)).toBe(2048);
    expect(history.tx.at(-1)).toBe(1024);
    expect(history.memory.at(-1)).toBeCloseTo(1 - 6075990016 / 8319410176);
    const sample = history.latest!;
    expect(sample.disk).toEqual({ total: 977843695616, used: 78190272512, mount: '/' });
    expect(sample.top).toEqual([
      { cpu: 12.5, rss: 204800 * 1024, name: 'node' },
      { cpu: 0.3, rss: 4096 * 1024, name: 'sshd: user@pts/0' },
    ]);
  });

  it('treats a counter that went backwards (a reboot) as unknown rather than negative', () => {
    const history = new StatsHistory();
    history.add(parseStats(linux('1000 800', '9000 9000'), 0));
    history.add(parseStats(linux('1400 1100', '10 10'), 2000));
    expect(history.rx.at(-1)).toBeNull();
  });

  it('reads this machine with the same script a sandbox runs', async () => {
    const sample = await readStats(localExec());
    expect(sample.cpus).toBeGreaterThan(0);
    expect(sample.memory!.total).toBeGreaterThan(sample.memory!.available);
    expect(sample.disk!.total).toBeGreaterThan(0);
    expect(sample.load).toHaveLength(3);
    expect(sample.cpuTicks ?? sample.cpuPs).toBeDefined();
  });

  it('formats sizes in binary units', () => {
    expect([512, 3.4 * 1024 ** 2, 26 * 1024 ** 3].map(formatBytes)).toEqual(['512 B', '3.4 MiB', '26 GiB']);
  });
});
