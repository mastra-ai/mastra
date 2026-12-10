import type { MigrationMode, MigrationRunReport } from './report.js';
import type { MigrateFactoryStorageOptions } from './index.js';

/** What the command needs from a Factory: the host's configured `MastraFactory` satisfies it. */
export interface FactoryMigrateTarget {
  migrate(options?: Omit<MigrateFactoryStorageOptions, 'storage'>): Promise<MigrationRunReport>;
}

export interface RunFactoryMigrateCommandOptions {
  factory: FactoryMigrateTarget;
  /** Arguments after the script name, such as `process.argv.slice(2)`. */
  argv: readonly string[];
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  signal?: AbortSignal;
}

/** Apply finished the store, or a status or dry-run read it. */
export const MIGRATE_EXIT_OK = 0;
/** A migration failed, the run lost its lease, or the store could not be read. */
export const MIGRATE_EXIT_FAILED = 1;
/** Work remains: an entry is blocked or pending, the run was cut short, or it ran for one project. */
export const MIGRATE_EXIT_INCOMPLETE = 2;
/** Another run holds the store lease; this one changed nothing. */
export const MIGRATE_EXIT_LEASE_HELD = 3;
/** The arguments were not understood. */
export const MIGRATE_EXIT_USAGE = 64;

const USAGE = [
  'Usage: factory migrate [--status | --dry-run] [--project <orgId>/<projectId>] [--json]',
  '  (no mode)   apply pending migrations',
  '  --status    report where each migration stands; changes nothing',
  '  --dry-run   also estimate what each pending migration would change; changes nothing',
  '  --project   limit project migrations to one project',
  '  --json      print the full report as JSON',
].join('\n');

type Parsed = { mode: MigrationMode; json: boolean; projectFilter?: { orgId: string; factoryProjectId: string } };

function parse(argv: readonly string[]): Parsed | string {
  let mode: MigrationMode = 'apply';
  let json = false;
  let projectFilter: Parsed['projectFilter'];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--status' || arg === '--dry-run') {
      if (mode !== 'apply') return 'Pass at most one of --status and --dry-run.';
      mode = arg === '--status' ? 'status' : 'dry-run';
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--project') {
      const value = argv[++i];
      const slash = value?.indexOf('/') ?? -1;
      if (!value || slash <= 0 || slash === value.length - 1) {
        return '--project needs <orgId>/<projectId>.';
      }
      projectFilter = { orgId: value.slice(0, slash), factoryProjectId: value.slice(slash + 1) };
    } else {
      return `Unknown argument: ${arg}`;
    }
  }
  return { mode, json, ...(projectFilter ? { projectFilter } : {}) };
}

/** The exit code a report earns. */
export function migrateExitCode(report: MigrationRunReport): number {
  if (report.outcome === 'leaseHeld') return MIGRATE_EXIT_LEASE_HELD;
  if (report.outcome === 'notInspectable' || report.outcome === 'leaseLost') return MIGRATE_EXIT_FAILED;
  if (report.mode !== 'apply') return MIGRATE_EXIT_OK;
  if (report.entries.some(entry => entry.status === 'failed')) return MIGRATE_EXIT_FAILED;
  if (report.partial || !report.complete) return MIGRATE_EXIT_INCOMPLETE;
  return MIGRATE_EXIT_OK;
}

// Error text can quote a connection string; keep credentials and hosts out of the output.
function redact(text: string): string {
  return text.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<redacted url>');
}

function summary(report: MigrationRunReport): string[] {
  const lines = [`Factory migrations (${report.mode}): ${report.outcome}${report.partial ? ', one project only' : ''}`];
  if (report.error) lines.push(`  ${redact(report.error)}`);
  if (report.leasedBy) {
    lines.push(`  Lease held by ${report.leasedBy.owner} until ${report.leasedBy.expiresAt.toISOString()}`);
  }
  if (report.entries.length === 0 && !report.error) lines.push('  No migrations are registered.');
  for (const entry of report.entries) {
    const counts = Object.entries(entry.scopes)
      .filter(([, count]) => count > 0)
      .map(([status, count]) => `${status} ${count}`)
      .join(', ');
    const parts = [`  ${entry.id}  ${entry.status}`, counts && `(${counts})`, entry.note && `- ${entry.note}`];
    lines.push(parts.filter(Boolean).join(' '));
    // Each migration counts in its own unit: rows, or projects for the board and intake rule migrations.
    if (entry.estimate) lines.push(`    about ${entry.estimate.rows} left to change`);
    for (const missing of entry.missing ?? []) {
      lines.push(
        `    needs ${missing.collection}: ${missing.reason}${missing.createdBy ? ` (created by ${missing.createdBy})` : ''}`,
      );
    }
    for (const { scopeKey, error } of entry.errors) lines.push(`    ${scopeKey}: ${redact(error)}`);
  }
  if (report.mode === 'apply') lines.push(report.complete ? 'Store is up to date.' : 'Store is not up to date.');
  return lines;
}

/**
 * The `factory migrate` command for a host script. Factory ships no binary: the host builds its
 * configured `MastraFactory` and passes its arguments here, then exits with the returned code.
 */
export async function runFactoryMigrateCommand(options: RunFactoryMigrateCommandOptions): Promise<number> {
  const stdout = options.stdout ?? (line => process.stdout.write(`${line}\n`));
  const stderr = options.stderr ?? (line => process.stderr.write(`${line}\n`));
  const parsed = parse(options.argv);
  if (typeof parsed === 'string') {
    stderr(parsed);
    stderr(USAGE);
    return MIGRATE_EXIT_USAGE;
  }
  let report: MigrationRunReport;
  try {
    report = await options.factory.migrate({
      mode: parsed.mode,
      ...(parsed.projectFilter ? { projectFilter: parsed.projectFilter } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    stderr(`Factory migrations failed: ${redact(error instanceof Error ? error.message : String(error))}`);
    return MIGRATE_EXIT_FAILED;
  }
  if (parsed.json) {
    // Redact string values, not the serialized text, so the output stays valid JSON.
    stdout(JSON.stringify(report, (_key, value: unknown) => (typeof value === 'string' ? redact(value) : value), 2));
  } else {
    for (const line of summary(report)) stdout(line);
  }
  return migrateExitCode(report);
}
