import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DISTINCT_ID_PATTERN = /^mastra-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let cachedDistinctId: string | undefined;
let cachedSavedEnabled: { value: boolean | undefined } | undefined;

export function isValidTelemetryDistinctId(value: unknown): value is string {
  return typeof value === 'string' && DISTINCT_ID_PATTERN.test(value);
}

export function createTelemetryDistinctId(): string {
  return `mastra-${randomUUID()}`;
}

function analyticsFilePath(): string {
  return path.join(os.homedir(), '.mastra', 'analytics.json');
}

function legacyAnalyticsFilePath(): string {
  return path.join(os.homedir(), '.mastracode', 'analytics.json');
}

function settingsFilePath(): string {
  return path.join(os.homedir(), '.mastra', 'telemetry.json');
}

type JsonFileRead =
  | { status: 'ok'; record: Record<string, unknown> }
  | { status: 'missing' }
  /** The file exists but can't be read, for example it belongs to another user. */
  | { status: 'unreadable' }
  /** The file was read but isn't a JSON object. */
  | { status: 'corrupt' };

function readJsonFile(filePath: string): JsonFileRead {
  let text: string;
  try {
    text = readFileSync(filePath, 'utf-8');
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? { status: 'missing' } : { status: 'unreadable' };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { status: 'ok', record: parsed as Record<string, unknown> };
    }
  } catch {
    // Not JSON.
  }
  return { status: 'corrupt' };
}

function readAnalyticsRecord(filePath: string): Record<string, unknown> | undefined {
  const read = readJsonFile(filePath);
  return read.status === 'ok' ? read.record : undefined;
}

/**
 * Moves an unparseable analytics file out of the way so the exclusive create below can replace it.
 * Another process may have repaired the file in between: a valid file moved aside is put back.
 */
function removeCorruptAnalyticsFile(filePath: string): void {
  const asidePath = `${filePath}.${process.pid}.${randomUUID()}.corrupt`;
  try {
    renameSync(filePath, asidePath);
  } catch {
    return;
  }
  try {
    if (isValidTelemetryDistinctId(readAnalyticsRecord(asidePath)?.distinctId)) {
      linkSync(asidePath, filePath);
    }
  } catch {
    // Someone created a new file meanwhile; the exclusive create below reads theirs.
  } finally {
    try {
      unlinkSync(asidePath);
    } catch {
      // Already gone.
    }
  }
}

function writeAnalyticsRecord(filePath: string, record: Record<string, unknown>, exclusive: boolean): boolean {
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(temporaryPath, JSON.stringify(record), { mode: 0o600 });
    if (exclusive) {
      // link() fails when another process created the file first, so exactly one wins.
      linkSync(temporaryPath, filePath);
    } else {
      renameSync(temporaryPath, filePath);
    }
    return true;
  } catch {
    return false;
  } finally {
    try {
      unlinkSync(temporaryPath);
    } catch {
      // Renamed or never created.
    }
  }
}

/**
 * The anonymous install id every Mastra product sends with its events.
 *
 * Resolved lazily: a UUID-shaped id forwarded by the CLI to a child process wins, then the
 * shared file in `~/.mastra/analytics.json`, then the legacy Mastra Code file. Hostname-derived
 * ids from older releases are never reused. Writes are atomic and keep other keys in the file.
 */
export function getTelemetryDistinctId(): string {
  if (cachedDistinctId) {
    return cachedDistinctId;
  }

  const forwarded = process.env['MASTRA_CLI_DISTINCT_ID']?.trim();
  if (isValidTelemetryDistinctId(forwarded)) {
    cachedDistinctId = forwarded;
    return cachedDistinctId;
  }

  const analyticsPath = analyticsFilePath();
  const read = readJsonFile(analyticsPath);
  if (read.status === 'unreadable') {
    // Never replace a file this process can't read; the id lives for this process only.
    cachedDistinctId = createTelemetryDistinctId();
    return cachedDistinctId;
  }
  const record = read.status === 'ok' ? read.record : undefined;
  if (isValidTelemetryDistinctId(record?.distinctId)) {
    cachedDistinctId = record.distinctId;
    return cachedDistinctId;
  }

  const legacy = readAnalyticsRecord(legacyAnalyticsFilePath());
  if (isValidTelemetryDistinctId(legacy?.distinctId)) {
    writeAnalyticsRecord(analyticsPath, { ...(record ?? {}), distinctId: legacy.distinctId }, false);
    cachedDistinctId = legacy.distinctId;
    return cachedDistinctId;
  }

  if (read.status === 'corrupt') {
    removeCorruptAnalyticsFile(analyticsPath);
  }

  const fresh = createTelemetryDistinctId();
  const written = writeAnalyticsRecord(analyticsPath, { ...(record ?? {}), distinctId: fresh }, record === undefined);
  if (written) {
    cachedDistinctId = fresh;
    return cachedDistinctId;
  }

  const winner = readAnalyticsRecord(analyticsPath);
  cachedDistinctId = isValidTelemetryDistinctId(winner?.distinctId) ? winner.distinctId : fresh;
  return cachedDistinctId;
}

/**
 * The choice saved with `mastra telemetry disable|enable`, or `undefined` when none was saved.
 *
 * Kept in `~/.mastra/telemetry.json`, which older releases never rewrite. A settings or install-id
 * file that exists but can't be read or parsed counts as opted out, so a saved opt-out is never lost.
 */
export function getSavedTelemetryEnabled(): boolean | undefined {
  if (!cachedSavedEnabled) {
    cachedSavedEnabled = { value: readSavedTelemetryEnabled() };
  }
  return cachedSavedEnabled.value;
}

function readSavedTelemetryEnabled(): boolean | undefined {
  if (readJsonFile(analyticsFilePath()).status === 'unreadable') {
    return false;
  }
  const settings = readJsonFile(settingsFilePath());
  switch (settings.status) {
    case 'missing':
      return undefined;
    case 'ok': {
      const enabled = settings.record.enabled;
      if (enabled === undefined) {
        return undefined;
      }
      return enabled === true;
    }
    default:
      return false;
  }
}

/** Saves the telemetry choice in `~/.mastra/telemetry.json`. Returns whether it was written. */
export function saveTelemetryEnabled(enabled: boolean): boolean {
  const written = writeAnalyticsRecord(settingsFilePath(), { enabled }, false);
  cachedSavedEnabled = undefined;
  return written;
}

export function resetTelemetryIdentityForTests(): void {
  cachedDistinctId = undefined;
  cachedSavedEnabled = undefined;
}
