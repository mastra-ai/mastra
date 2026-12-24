import type { MastraDBMessage } from '../agent/message-list/state/types';
import { isUserAuthoredMessage } from '../agent/signals';
import type { ComputeStateSignalArgs, ComputeStateSignalResult, InputProcessorOrWorkflow } from '../processors';

import { SignalProvider } from './signal-provider';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DEFAULT_INTERVAL_MS = 15 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const DEFAULT_MESSAGE_ZONES = 10;
/** Distinct `timeZone` values examined per step, cached or not, so the result never depends on the cache. */
const ZONE_SCAN_BUDGET = 16;
const MAX_ZONE_LENGTH = 64;
const ZONE_CACHE_SIZE = 256;

const TIME_TAG = 'current-time';
const TIME_UPDATE_TAG = 'current-time-update';

/** Formats the time shown to the model. */
export type TimeSignalFormatter = (date: Date, options: { timeZone: string; locale: string }) => string;

export type TimeSignalProviderOptions = {
  /**
   * How often the time shown to the model moves on: `'minute'`, `'hour'`, `'day'`, or milliseconds.
   * With `align` (the default) a number must be whole minutes that divide a day. Defaults to 15 minutes.
   */
  interval?: 'minute' | 'hour' | 'day' | number;
  /** Start time in Unix milliseconds used by an elapsed-time formatter. A change starts a fresh snapshot. */
  timeOrigin?: number;
  /** IANA time zone, e.g. `'America/Los_Angeles'`. Defaults to the host's time zone. */
  timeZone?: string;
  /**
   * IANA time zones to report, instead of `timeZone`. All of them share one `<current-time>` tag,
   * one line per zone, and the tag moves on when any zone enters a new interval.
   */
  timeZones?: readonly string[];
  /** Locale for the default format. Defaults to `'en-US'`. */
  locale?: string;
  /**
   * Overrides the default text. The default shows as much as the interval resolves:
   * the date for a day, the hour for whole hours, the minute otherwise. With an override,
   * every update repeats the full text, since the lane can't tell which parts it shows.
   */
  format?: Intl.DateTimeFormatOptions | TimeSignalFormatter;
  /**
   * `true` (default): the time moves on at wall-clock boundaries in each zone (12:00, 12:15, ...).
   * `false`: it moves on once `interval` has passed since the last time the model was shown.
   */
  align?: boolean;
  /**
   * Also report the zones users send as `timeZone` in the attributes or metadata of their messages (default `true`).
   * At each step the newest valid zones among the user messages in context are added after the
   * configured ones, up to `max` (default 10). `false` reports only the configured zones.
   */
  messageTimeZones?: boolean | { max?: number };
};

const NAMED_INTERVALS = { minute: MINUTE_MS, hour: HOUR_MS, day: DAY_MS } as const;

function resolveInterval(interval: TimeSignalProviderOptions['interval'], align: boolean): number {
  const ms = typeof interval === 'string' ? NAMED_INTERVALS[interval] : (interval ?? DEFAULT_INTERVAL_MS);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new Error(`TimeSignalProvider: interval must be a positive number of milliseconds, got ${String(interval)}`);
  }
  if (align) {
    if (ms % MINUTE_MS !== 0) {
      throw new Error(`TimeSignalProvider: an aligned interval must be whole minutes, got ${ms}ms`);
    }
    if (DAY_MS % ms !== 0) {
      throw new Error(
        `TimeSignalProvider: an aligned interval must divide a day evenly, got ${ms / MINUTE_MS} minutes`,
      );
    }
  }
  return ms;
}

/** The canonical IANA name of `timeZone`; throws for a zone `Intl` doesn't know. */
function resolveTimeZone(timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone }).resolvedOptions().timeZone;
  } catch {
    throw new Error(`TimeSignalProvider: unknown time zone ${JSON.stringify(timeZone)}`);
  }
}

const DATE_FIELDS: Intl.DateTimeFormatOptions = { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' };

function defaultFormatter(intervalMs: number): TimeSignalFormatter {
  if (intervalMs >= DAY_MS) {
    return (date, { timeZone, locale }) => {
      const day = new Intl.DateTimeFormat(locale, { ...DATE_FIELDS, timeZone }).format(date);
      const zone = new Intl.DateTimeFormat(locale, { timeZone, timeZoneName: 'short' })
        .formatToParts(date)
        .find(part => part.type === 'timeZoneName')?.value;
      return zone ? `${day} (${zone})` : day;
    };
  }
  const fields: Intl.DateTimeFormatOptions =
    intervalMs % HOUR_MS === 0
      ? { ...DATE_FIELDS, hour: 'numeric', timeZoneName: 'short' }
      : { ...DATE_FIELDS, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' };
  return (date, { timeZone, locale }) => new Intl.DateTimeFormat(locale, { ...fields, timeZone }).format(date);
}

/** The time of day at the interval's precision, for an update within the same local date. */
function timeOfDayFormatter(intervalMs: number): TimeSignalFormatter {
  if (intervalMs >= DAY_MS) return defaultFormatter(intervalMs);
  const fields: Intl.DateTimeFormatOptions =
    intervalMs % HOUR_MS === 0
      ? { hour: 'numeric', timeZoneName: 'short' }
      : { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' };
  return (date, { timeZone, locale }) => new Intl.DateTimeFormat(locale, { ...fields, timeZone }).format(date);
}

/** The wall clock in `timeZone`: local date, milliseconds since local midnight, and UTC offset. */
function localClock(date: Date, timeZone: string): { date: string; msOfDay: number; offset: string } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'longOffset',
  }).formatToParts(date);
  const field = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value ?? '';
  const offset = field('timeZoneName').replace(/^GMT/, '') || '+00:00';
  return {
    date: `${field('year')}-${field('month')}-${field('day')}`,
    msOfDay:
      Number(field('hour')) * HOUR_MS +
      Number(field('minute')) * MINUTE_MS +
      Number(field('second')) * 1000 +
      date.getUTCMilliseconds(),
    offset,
  };
}

type ShownTime = { timeOrigin?: unknown; iso?: unknown; timeZones?: unknown; cacheKey?: unknown };

/** The row the model last saw (the latest delta, or else the snapshot): its time, zones and key. */
function lastShown(args: ComputeStateSignalArgs): ShownTime | undefined {
  const shown = args.deltasSinceSnapshot.at(-1) ?? args.lastSnapshot;
  if (!shown) return undefined;
  const value = shown.metadata?.value as ShownTime | undefined;
  const state = shown.metadata?.state as ShownTime | undefined;
  return { timeOrigin: value?.timeOrigin, iso: value?.iso, timeZones: value?.timeZones, cacheKey: state?.cacheKey };
}

/**
 * The zone a user message carries. Agent-facing signal `attributes` come first, then the signal's
 * own `metadata`, then message `metadata`. The first one set to a non-empty string is the only one
 * read: an invalid value there skips the message rather than falling back.
 */
function messageTimeZone(message: MastraDBMessage): string | undefined {
  const metadata = message.content?.metadata as
    | {
        timeZone?: unknown;
        signal?: { attributes?: { timeZone?: unknown }; metadata?: { timeZone?: unknown } };
      }
    | undefined;
  for (const value of [
    metadata?.signal?.attributes?.timeZone,
    metadata?.signal?.metadata?.timeZone,
    metadata?.timeZone,
  ]) {
    if (typeof value === 'string' && value) return value;
  }
  return undefined;
}

function resolveMessageZoneLimit(option: TimeSignalProviderOptions['messageTimeZones']): number {
  if (option === false) return 0;
  const max = option === true || option === undefined ? DEFAULT_MESSAGE_ZONES : (option.max ?? DEFAULT_MESSAGE_ZONES);
  if (!Number.isInteger(max) || max < 1) {
    throw new Error(`TimeSignalProvider: messageTimeZones.max must be a positive integer, got ${String(max)}`);
  }
  return max;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Input processor that keeps one `<current-time>` state signal current for every configured zone.
 * It reads the clock at each model step. With no snapshot in the context window it emits a full
 * `<current-time>` snapshot, one line per zone; after that, each time the interval moves on in any
 * zone it emits a `<current-time-update>` delta: the time of day per zone, or the full date and time
 * for a zone whose local date has rolled over. It holds no per-thread state and no timers.
 */
class TimeStateProcessor {
  readonly id = 'time-state';
  // The runner reads this lane's rows under `stateId`; it must match the emitted lane id.
  readonly stateId = TIME_TAG;

  readonly #timeOrigin?: number;
  readonly #intervalMs: number;
  readonly timeZones: readonly string[];
  readonly #locale: string;
  readonly #align: boolean;
  readonly #format: TimeSignalFormatter;
  readonly #formatTime: TimeSignalFormatter;
  readonly #configured: ReadonlySet<string>;
  readonly #messageZoneLimit: number;
  /** Canonical names by raw value, `null` for rejected values; least recently used first. */
  readonly #zoneCache = new Map<string, string | null>();

  constructor(options: Omit<TimeSignalProviderOptions, 'timeZone' | 'timeZones'>, timeZones: readonly string[]) {
    this.#messageZoneLimit = resolveMessageZoneLimit(options.messageTimeZones);
    this.#configured = new Set(timeZones.map(resolveTimeZone));
    if (options.timeOrigin !== undefined && !Number.isFinite(options.timeOrigin)) {
      throw new Error('TimeSignalProvider: timeOrigin must be a finite number of milliseconds.');
    }
    this.#timeOrigin = options.timeOrigin;
    this.#align = options.align ?? true;
    this.#intervalMs = resolveInterval(options.interval, this.#align);
    this.timeZones = timeZones;
    this.#locale = options.locale ?? 'en-US';
    const format = options.format;
    this.#format =
      typeof format === 'function'
        ? format
        : format
          ? (date, { timeZone, locale }) => new Intl.DateTimeFormat(locale, { ...format, timeZone }).format(date)
          : defaultFormatter(this.#intervalMs);
    this.#formatTime = format ? this.#format : timeOfDayFormatter(this.#intervalMs);
  }

  #canonicalZone(raw: string): string | undefined {
    let canonical = this.#zoneCache.get(raw);
    if (canonical !== undefined) {
      this.#zoneCache.delete(raw);
    } else {
      try {
        canonical = new Intl.DateTimeFormat('en-US', { timeZone: raw }).resolvedOptions().timeZone;
      } catch {
        canonical = null;
      }
      if (this.#zoneCache.size >= ZONE_CACHE_SIZE) this.#zoneCache.delete(this.#zoneCache.keys().next().value!);
    }
    this.#zoneCache.set(raw, canonical);
    return canonical ?? undefined;
  }

  /**
   * The configured zones, then the newest valid zones users sent as `timeZone`, sorted by
   * canonical name so the list only changes when the set does. Scans newest first and stops after
   * `ZONE_SCAN_BUDGET` distinct values: a zone behind that many newer ones is left out.
   */
  #zones(messages: readonly MastraDBMessage[] | undefined): readonly string[] {
    if (!this.#messageZoneLimit || !messages?.length) return this.timeZones;
    const seen = new Set<string>();
    const learned = new Set<string>();
    for (let i = messages.length - 1; i >= 0 && learned.size < this.#messageZoneLimit; i--) {
      const message = messages[i]!;
      if (!isUserAuthoredMessage(message)) continue;
      const raw = messageTimeZone(message);
      if (typeof raw !== 'string' || !raw || raw.length > MAX_ZONE_LENGTH || seen.has(raw)) continue;
      if (seen.size === ZONE_SCAN_BUDGET) break;
      seen.add(raw);
      const canonical = this.#canonicalZone(raw);
      if (canonical && !this.#configured.has(canonical)) learned.add(canonical);
    }
    return learned.size ? [...this.timeZones, ...[...learned].sort()] : this.timeZones;
  }

  /** The bucket the clock is in for one zone, keyed by its local wall-clock start. */
  #bucket(now: Date, timeZone: string): string {
    // A day bucket is just the local date, so it holds across DST changes. Shorter buckets add the
    // UTC offset, so the two passes of a repeated fall-back hour differ.
    const clock = localClock(now, timeZone);
    if (this.#intervalMs === DAY_MS) return clock.date;
    const startMinutes = (clock.msOfDay - (clock.msOfDay % this.#intervalMs)) / MINUTE_MS;
    return `${clock.date}T${pad(Math.floor(startMinutes / 60))}:${pad(startMinutes % 60)}${clock.offset}`;
  }

  computeStateSignal(args: ComputeStateSignalArgs): ComputeStateSignalResult {
    const now = new Date();
    const zones = this.#zones(args.messages);
    // Deltas only make sense next to their snapshot, so the base must be visible to the model. It
    // must also list these zones, in this order: another agent on the thread may have written it.
    const shown = args.contextWindow.hasSnapshot ? lastShown(args) : undefined;
    const shownZones = shown?.timeZones;
    const inWindow =
      typeof shown?.iso === 'string' &&
      shown.timeOrigin === this.#timeOrigin &&
      Array.isArray(shownZones) &&
      shownZones.length === zones.length &&
      shownZones.every((zone, i) => zone === zones[i]);
    // A new origin needs a distinct key even in the same clock bucket, or the runner drops the snapshot.
    const prefix = this.#timeOrigin === undefined ? 'time:' : `time:${this.#timeOrigin}:`;
    let cacheKey: string;

    if (this.#align) {
      // The lane moves on when any zone enters a new bucket. The key names the zones, since the
      // runner drops a row whose key repeats, and another zone list can share these buckets.
      cacheKey = `${prefix}${zones.map(timeZone => `${timeZone}=${this.#bucket(now, timeZone)}`).join('|')}`;
      if (inWindow && shown.cacheKey === cacheKey) return;
    } else {
      const last = inWindow ? Date.parse(shown.iso as string) : NaN;
      if (inWindow && now.getTime() - last < this.#intervalMs) return;
      cacheKey = `${prefix}${zones.join('|')}@${now.toISOString()}`;
    }

    const value = {
      iso: now.toISOString(),
      timeZones: zones,
      interval: this.#intervalMs,
      ...(this.#timeOrigin !== undefined && { timeOrigin: this.#timeOrigin }),
    };
    const line = (timeZone: string, format: TimeSignalFormatter) =>
      `${timeZone}: ${format(now, { timeZone, locale: this.#locale })}`;
    if (!inWindow) {
      return {
        id: this.stateId,
        tagName: TIME_TAG,
        mode: 'snapshot',
        cacheKey,
        contents: zones.map(timeZone => line(timeZone, this.#format)).join('\n'),
        value,
      };
    }

    const shownAt = new Date(shown.iso as string);
    const rolled = zones.filter(timeZone => localClock(shownAt, timeZone).date !== localClock(now, timeZone).date);
    const changed = rolled.length ? 'date' : 'time';
    return {
      id: this.stateId,
      tagName: TIME_UPDATE_TAG,
      mode: 'delta',
      cacheKey,
      contents: zones
        .map(timeZone => line(timeZone, rolled.includes(timeZone) ? this.#format : this.#formatTime))
        .join('\n'),
      attributes: { changed },
      value,
      delta: { changed, ...(rolled.length ? { rolledOver: rolled } : {}) },
    };
  }
}

/**
 * Keeps the agent aware of the current time through a `<current-time>` state signal.
 *
 * The time is read at each model step. The model gets one full `<current-time>` snapshot with a line
 * per zone, then a short `<current-time-update>` delta each time the configured interval moves on in
 * any zone: the time of day per zone, or the full date for a zone whose local date rolled over. One
 * agent takes one provider; list several zones in `timeZones`. When the snapshot leaves the context
 * window, the next step appends a fresh snapshot for the deltas that follow. Idle threads cost
 * nothing and no timers run. Every snapshot and delta is a persisted signal row that stays in the
 * prompt: a long run at `'minute'` carries one delta for each minute in which it takes a step.
 * Requires agent memory, like every state lane.
 *
 * @example
 * ```ts
 * const agent = new Agent({
 *   // ...
 *   memory,
 *   signals: [new TimeSignalProvider({ timeZones: ['UTC', 'America/New_York'] })],
 * });
 * ```
 */
export class TimeSignalProvider extends SignalProvider<'time-signals'> {
  readonly id = 'time-signals';

  readonly #processor: TimeStateProcessor;

  constructor(options: TimeSignalProviderOptions = {}) {
    super();
    const { timeZone, timeZones, ...rest } = options;
    if (timeZone !== undefined && timeZones !== undefined) {
      throw new Error('TimeSignalProvider: specify timeZone or timeZones, not both.');
    }
    // Show each zone as given; compare canonical names, so `UTC` and `Etc/UTC` count as one.
    const zones = timeZones ?? [timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone];
    if (!zones.length) throw new Error('TimeSignalProvider: timeZones must contain at least one zone.');
    if (new Set(zones.map(resolveTimeZone)).size !== zones.length) {
      throw new Error('TimeSignalProvider: duplicate time zone.');
    }
    this.#processor = new TimeStateProcessor(rest, zones);
  }

  getInputProcessors(): InputProcessorOrWorkflow[] {
    return [this.#processor];
  }
}
