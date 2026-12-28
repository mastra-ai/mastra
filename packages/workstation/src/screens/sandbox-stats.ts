import type { SandboxExec } from '../editor/exec.js';
import { STEP_TIMEOUT_SECONDS } from '../editor/exec.js';

/**
 * Reads a sandbox's vitals from inside it, as `key=value` lines. Linux sandboxes answer from `/proc`;
 * the BSD fallbacks let a macOS machine stand in for one in tests. Anything a system can't answer is
 * left out rather than guessed.
 */
export const STATS_SCRIPT = String.raw`dir=/workspace; [ -d "$dir" ] || dir=$HOME
printf 'dir=%s\n' "$dir"
printf 'cpus=%s\n' "$(getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null)"
if [ -r /proc/stat ]; then
  awk '/^cpu / { t = 0; for (i = 2; i <= NF; i++) t += $i; printf "cpu_ticks=%.0f %.0f\n", t, $5 + $6; exit }' /proc/stat
else
  ps -A -o pcpu= 2>/dev/null | awk '{ s += $1; n++ } END { if (n) printf "cpu_ps=%.1f\n", s }'
fi
if [ -r /proc/meminfo ]; then
  awk '/^MemTotal:/ { t = $2 } /^MemAvailable:/ { a = $2 } END { if (t) printf "mem=%.0f %.0f\n", t * 1024, a * 1024 }' /proc/meminfo
elif command -v vm_stat >/dev/null 2>&1; then
  vm_stat | awk -v t="$(sysctl -n hw.memsize 2>/dev/null)" '/page size of/ { p = $8 } /^Pages (free|inactive|speculative):/ { f += $NF } END { if (t && p) printf "mem=%.0f %.0f\n", t, f * p }'
fi
df -kP "$dir" 2>/dev/null | awk 'NR == 2 { printf "disk=%.0f %.0f %s\n", $2 * 1024, $3 * 1024, $NF }'
if [ -r /proc/loadavg ]; then printf 'load=%s\n' "$(cut -d' ' -f1-3 /proc/loadavg)"
else printf 'load=%s\n' "$(sysctl -n vm.loadavg 2>/dev/null | tr -d '{}' | awk '{ print $1, $2, $3 }')"; fi
if [ -r /proc/uptime ]; then printf 'uptime=%s\n' "$(cut -d' ' -f1 /proc/uptime)"
else boot=$(sysctl -n kern.boottime 2>/dev/null | sed -n 's/^{ sec = \([0-9]*\).*/\1/p'); [ -n "$boot" ] && printf 'uptime=%s\n' "$(( $(date +%s) - boot ))"; fi
if [ -r /proc/net/dev ]; then
  awk 'NR > 2 { sub(/:/, " "); if ($1 != "lo") { rx += $2; tx += $10 } } END { printf "net=%.0f %.0f\n", rx, tx }' /proc/net/dev
fi
if [ -d /proc/1 ]; then set -- /proc/[0-9]*; printf 'processes=%s\n' "$#"
else ps -A -o pid= 2>/dev/null | awk 'END { if (NR) printf "processes=%s\n", NR }'; fi
ps -A -o pcpu=,rss=,comm= 2>/dev/null | sort -rn | head -n 5 | awk '{ c = $1; r = $2; $1 = ""; $2 = ""; sub(/^ +/, ""); printf "top=%s %s %s\n", c, r, $0 }'
`;

/** One reading of the sandbox, at `at` (ms since the epoch, this machine's clock). */
export interface StatsSample {
  at: number;
  dir?: string;
  cpus?: number;
  /** `/proc/stat`'s cumulative ticks, busy and idle together, then idle; a percentage needs two. */
  cpuTicks?: [total: number, idle: number];
  /** Every process's CPU share added up, where ticks aren't available. */
  cpuPs?: number;
  memory?: { total: number; available: number };
  disk?: { total: number; used: number; mount: string };
  load?: [number, number, number];
  /** Seconds since the sandbox booted. */
  uptime?: number;
  /** Bytes received and sent since boot, every interface but loopback. */
  net?: { rx: number; tx: number };
  processes?: number;
  /** The busiest processes, busiest first. */
  top: { cpu: number; rss: number; name: string }[];
}

const number = (text: string | undefined) => {
  const value = Number(text);
  return text !== undefined && text.trim() !== '' && Number.isFinite(value) ? value : undefined;
};

/** Reads the script's lines into a sample, skipping any it can't make sense of. */
export function parseStats(output: string, at = Date.now()): StatsSample {
  const sample: StatsSample = { at, top: [] };
  for (const line of output.split('\n')) {
    const split = line.indexOf('=');
    if (split < 0) continue;
    const key = line.slice(0, split);
    const value = line.slice(split + 1).trim();
    const parts = value.split(/\s+/);
    const [a, b, c] = parts.map(part => number(part));
    if (key === 'dir' && value) sample.dir = value;
    else if (key === 'cpus' && a) sample.cpus = a;
    else if (key === 'cpu_ticks' && a !== undefined && b !== undefined) sample.cpuTicks = [a, b];
    else if (key === 'cpu_ps' && a !== undefined) sample.cpuPs = a;
    else if (key === 'mem' && a && b !== undefined) sample.memory = { total: a, available: Math.min(a, b) };
    else if (key === 'disk' && a && b !== undefined)
      sample.disk = { total: a, used: b, mount: parts.slice(2).join(' ') || '/' };
    else if (key === 'load' && a !== undefined && b !== undefined && c !== undefined) sample.load = [a, b, c];
    else if (key === 'uptime' && a !== undefined) sample.uptime = a;
    else if (key === 'net' && a !== undefined && b !== undefined) sample.net = { rx: a, tx: b };
    else if (key === 'processes' && a !== undefined) sample.processes = a;
    else if (key === 'top' && a !== undefined && b !== undefined && parts.length > 2)
      sample.top.push({ cpu: a, rss: b * 1024, name: basename(parts.slice(2).join(' ')) });
  }
  return sample;
}

/** A process named by its executable's path reads as the executable; one named by its command line stays as is. */
const basename = (name: string) => (name.startsWith('/') ? name.replace(/\/+$/, '').split('/').pop() || name : name);

/** Runs the script in the sandbox and reads its answer. */
export async function readStats(exec: SandboxExec, at = Date.now()): Promise<StatsSample> {
  const result = await exec(STATS_SCRIPT, { timeoutSeconds: STEP_TIMEOUT_SECONDS });
  if (result.exitCode !== 0 && !result.stdout.trim())
    throw new Error(result.stderr.trim() || `The stats command exited with ${result.exitCode}.`);
  return parseStats(result.stdout, at);
}

/** How many samples the charts keep: two minutes at the default interval. */
export const STATS_HISTORY = 60;

/** A run of samples and the rates that only exist between two of them. */
export class StatsHistory {
  #samples: StatsSample[] = [];
  /** CPU use, 0 to 1, one per sample; null where it couldn't be worked out. */
  readonly cpu: (number | null)[] = [];
  /** Memory in use, 0 to 1. */
  readonly memory: (number | null)[] = [];
  /** Bytes per second received and sent. */
  readonly rx: (number | null)[] = [];
  readonly tx: (number | null)[] = [];

  add(sample: StatsSample) {
    const previous = this.#samples.at(-1);
    this.#samples.push(sample);
    this.cpu.push(cpuShare(previous, sample));
    this.memory.push(sample.memory ? 1 - sample.memory.available / sample.memory.total : null);
    const seconds = previous ? (sample.at - previous.at) / 1000 : 0;
    const rate = (now?: number, before?: number) =>
      now === undefined || before === undefined || seconds <= 0 || now < before ? null : (now - before) / seconds;
    this.rx.push(rate(sample.net?.rx, previous?.net?.rx));
    this.tx.push(rate(sample.net?.tx, previous?.net?.tx));
    for (const series of [this.#samples, this.cpu, this.memory, this.rx, this.tx])
      if (series.length > STATS_HISTORY) series.splice(0, series.length - STATS_HISTORY);
  }

  get latest(): StatsSample | undefined {
    return this.#samples.at(-1);
  }

  get size(): number {
    return this.#samples.length;
  }
}

/** Ticks give the share since the last sample; without them, the processes' summed share over every core. */
function cpuShare(previous: StatsSample | undefined, sample: StatsSample): number | null {
  if (sample.cpuTicks) {
    if (!previous?.cpuTicks) return null;
    const total = sample.cpuTicks[0] - previous.cpuTicks[0];
    const idle = sample.cpuTicks[1] - previous.cpuTicks[1];
    return total > 0 ? Math.min(1, Math.max(0, 1 - idle / total)) : null;
  }
  if (sample.cpuPs === undefined) return null;
  return Math.min(1, Math.max(0, sample.cpuPs / 100 / (sample.cpus ?? 1)));
}

/** A size in binary units: "512 B", "3.4 MiB", "1.2 GiB". */
export function formatBytes(size: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = size;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return unit === 0 ? `${Math.round(value)} B` : `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

/** Seconds as "3d 4h", "2h 5m", "12m", "40s". */
export function formatUptime(seconds: number): string {
  const s = Math.floor(seconds);
  const days = Math.floor(s / 86_400);
  const hours = Math.floor((s % 86_400) / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  if (minutes) return `${minutes}m`;
  return `${s}s`;
}
