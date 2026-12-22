import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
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

function readAnalyticsRecord(filePath: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf-8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Missing or corrupt file: the next source or a fresh id is used.
  }
  return undefined;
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
  const record = readAnalyticsRecord(analyticsPath);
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

  if (record === undefined && existsSync(analyticsPath)) {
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

/** The choice saved with `mastra telemetry disable|enable`, or `undefined` when none was saved. */
export function getSavedTelemetryEnabled(): boolean | undefined {
  if (!cachedSavedEnabled) {
    const saved = readAnalyticsRecord(analyticsFilePath())?.telemetryEnabled;
    cachedSavedEnabled = { value: typeof saved === 'boolean' ? saved : undefined };
  }
  return cachedSavedEnabled.value;
}

/** Saves the telemetry choice in `~/.mastra/analytics.json`, keeping the other keys. Returns whether it was written. */
export function saveTelemetryEnabled(enabled: boolean): boolean {
  const analyticsPath = analyticsFilePath();
  const written = writeAnalyticsRecord(
    analyticsPath,
    { ...(readAnalyticsRecord(analyticsPath) ?? {}), telemetryEnabled: enabled },
    false,
  );
  cachedSavedEnabled = undefined;
  return written;
}

export function resetTelemetryIdentityForTests(): void {
  cachedDistinctId = undefined;
  cachedSavedEnabled = undefined;
}
