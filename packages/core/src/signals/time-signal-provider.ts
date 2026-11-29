import type { Agent } from '../agent/agent';
import type { ComputeStateSignalArgs, ComputeStateSignalResult, InputProcessorOrWorkflow } from '../processors';

import { SignalProvider } from './signal-provider';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DEFAULT_INTERVAL_MS = 15 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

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
  /** IANA time zone, e.g. `'America/Los_Angeles'`. Defaults to the host's time zone. */
  timeZone?: string;
  /** IANA time zones to report with this instance, instead of `timeZone`. */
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
   * `true` (default): the time moves on at wall-clock boundaries in `timeZone` (12:00, 12:15, ...).
   * `false`: it moves on once `interval` has passed since the last time the model was shown.
   */
  align?: boolean;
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

function resolveTimeZone(timeZone: string | undefined): string {
  const zone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    throw new Error(`TimeSignalProvider: unknown time zone ${JSON.stringify(zone)}`);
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

/** When the time the model last saw was read: the latest delta, or else the snapshot. */
function lastShownIso(args: ComputeStateSignalArgs): string | undefined {
  const shown = args.deltasSinceSnapshot.at(-1) ?? args.lastSnapshot;
  const iso = (shown?.metadata?.value as { iso?: unknown } | undefined)?.iso;
  return typeof iso === 'string' ? iso : undefined;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Input processor that keeps a `<current-time>` state signal current. It reads the clock at each model
 * step. With no snapshot in the context window it emits a full `<current-time>` snapshot; after that,
 * each time the interval moves on it emits a `<current-time-update>` delta: the time of day, or the
 * full date and time when the local date has rolled over. It holds no per-thread state and no timers.
 */
class TimeStateProcessor {
  readonly id = 'time-state';
  // The runner reads tracking under `stateId`; it must match the emitted lane id. One lane per
  // time zone keeps providers for different zones on one agent from overwriting each other.
  readonly stateId: string;

  readonly #intervalMs: number;
  readonly timeZone: string;
  readonly #locale: string;
  readonly #align: boolean;
  readonly #format: TimeSignalFormatter;
  readonly #formatTime: TimeSignalFormatter;

  constructor(options: TimeSignalProviderOptions = {}) {
    this.#align = options.align ?? true;
    this.#intervalMs = resolveInterval(options.interval, this.#align);
    this.timeZone = resolveTimeZone(options.timeZone);
    this.stateId = `${TIME_TAG}:${this.timeZone}`;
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

  computeStateSignal(args: ComputeStateSignalArgs): ComputeStateSignalResult {
    const now = new Date();
    // Deltas only make sense next to their snapshot, so the base must be visible to the model.
    const inWindow = Boolean(args.lastSnapshot) && args.contextWindow.hasSnapshot;
    let cacheKey: string;

    if (this.#align) {
      // Key the bucket by its local wall-clock start, so buckets align to boundaries in any
      // offset. A day bucket is just the local date, so it holds across DST changes. Shorter
      // buckets add the UTC offset, so the two passes of a repeated fall-back hour differ.
      const clock = localClock(now, this.timeZone);
      if (this.#intervalMs === DAY_MS) {
        cacheKey = `time:${clock.date}`;
      } else {
        const startMinutes = (clock.msOfDay - (clock.msOfDay % this.#intervalMs)) / MINUTE_MS;
        cacheKey = `time:${clock.date}T${pad(Math.floor(startMinutes / 60))}:${pad(startMinutes % 60)}${clock.offset}`;
      }
      if (inWindow && args.tracking?.currentCacheKey === cacheKey) return;
    } else {
      const last = args.tracking?.updatedAt ? Date.parse(args.tracking.updatedAt) : NaN;
      if (inWindow && now.getTime() - last < this.#intervalMs) return;
      cacheKey = `time:${now.toISOString()}`;
    }

    const options = { timeZone: this.timeZone, locale: this.#locale };
    const value = { iso: now.toISOString(), timeZone: this.timeZone, interval: this.#intervalMs };
    const shownIso = inWindow ? lastShownIso(args) : undefined;
    if (!shownIso) {
      return {
        id: this.stateId,
        tagName: TIME_TAG,
        mode: 'snapshot',
        cacheKey,
        contents: this.#format(now, options),
        attributes: { timeZone: this.timeZone },
        value,
      };
    }

    const changed =
      localClock(new Date(shownIso), this.timeZone).date === localClock(now, this.timeZone).date ? 'time' : 'date';
    const text = changed === 'date' ? this.#format(now, options) : this.#formatTime(now, options);
    return {
      id: this.stateId,
      tagName: TIME_UPDATE_TAG,
      mode: 'delta',
      cacheKey,
      contents: this.#formatTime === this.#format ? text : `Now ${text}`,
      attributes: { timeZone: this.timeZone, changed },
      value,
      delta: { changed },
    };
  }
}

/**
 * Keeps the agent aware of the current time through a `<current-time>` state signal.
 *
 * The time is read at each model step. The model gets one full `<current-time>` snapshot, then a
 * short `<current-time-update>` delta each time the configured interval moves on: the time of day,
 * or the full date when the local date rolls over. When the snapshot leaves the context window, the
 * next step appends a fresh snapshot for the deltas that follow. Idle threads cost nothing and no
 * timers run. Every snapshot and delta is a persisted signal row that stays in the prompt: a long
 * run at `'minute'` carries one delta per minute it spans. Requires agent memory, like every state lane.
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

  readonly #processors: TimeStateProcessor[];

  constructor(options: TimeSignalProviderOptions = {}) {
    super();
    if (options.timeZone !== undefined && options.timeZones !== undefined) {
      throw new Error('TimeSignalProvider: specify timeZone or timeZones, not both.');
    }
    const zones = options.timeZones ?? [options.timeZone];
    if (!zones.length) throw new Error('TimeSignalProvider: timeZones must contain at least one zone.');
    this.#processors = zones.map(timeZone => new TimeStateProcessor({ ...options, timeZone }));
    const resolved = this.#processors.map(processor => processor.timeZone);
    if (new Set(resolved).size !== resolved.length) throw new Error('TimeSignalProvider: duplicate time zone.');
  }

  connect(agent: Agent<any, any, any, any>): void {
    for (const provider of agent.listSignalProviders()) {
      if (provider === this || !(provider instanceof TimeSignalProvider)) continue;
      const clash = this.#processors.find(p => provider.#processors.some(other => other.timeZone === p.timeZone));
      if (clash) throw new Error(`Agent "${agent.id}" has two TimeSignalProviders for the time zone ${clash.timeZone}`);
    }
    super.connect(agent);
  }

  getInputProcessors(): InputProcessorOrWorkflow[] {
    return [...this.#processors];
  }
}
