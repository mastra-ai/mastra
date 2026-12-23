import { describe, expect, it } from 'vitest';
import { parseDoNotTrack, parseTelemetryDisabled, resolveTelemetrySetting } from './opt-out';

describe('parseTelemetryDisabled', () => {
  it.each(['1', 'true', 'TRUE', 'yes', ' Yes ', 'on', 'ON', '\ttrue\n'])('treats %j as disabled', value => {
    expect(parseTelemetryDisabled(value)).toBe(true);
  });

  it.each([undefined, null, '', '   ', '0', 'false', 'no', 'off', '2'])('treats %j as enabled', value => {
    expect(parseTelemetryDisabled(value)).toBe(false);
  });
});

describe('parseDoNotTrack', () => {
  it.each(['1', 'true', 'yes', 'anything', ' 1 '])('treats %j as disabled', value => {
    expect(parseDoNotTrack(value)).toBe(true);
  });

  it.each([undefined, null, '', '  ', '0', 'false', ' FALSE '])('treats %j as unset', value => {
    expect(parseDoNotTrack(value)).toBe(false);
  });
});

describe('resolveTelemetrySetting', () => {
  it('is on by default', () => {
    expect(resolveTelemetrySetting({})).toEqual({ enabled: true, source: 'default' });
  });

  it('uses the saved choice when no environment variable is set', () => {
    expect(resolveTelemetrySetting({ savedEnabled: false })).toEqual({ enabled: false, source: 'saved' });
    expect(resolveTelemetrySetting({ savedEnabled: true, DO_NOT_TRACK: '0' })).toEqual({
      enabled: true,
      source: 'saved',
    });
  });

  it('lets MASTRA_TELEMETRY_DISABLED override the saved choice both ways', () => {
    expect(resolveTelemetrySetting({ savedEnabled: true, MASTRA_TELEMETRY_DISABLED: 'true' })).toEqual({
      enabled: false,
      source: 'MASTRA_TELEMETRY_DISABLED',
    });
    expect(resolveTelemetrySetting({ savedEnabled: false, MASTRA_TELEMETRY_DISABLED: 'false' })).toEqual({
      enabled: true,
      source: 'MASTRA_TELEMETRY_DISABLED',
    });
  });

  it('lets DO_NOT_TRACK win over everything else', () => {
    expect(
      resolveTelemetrySetting({ DO_NOT_TRACK: '1', MASTRA_TELEMETRY_DISABLED: 'false', savedEnabled: true }),
    ).toEqual({ enabled: false, source: 'DO_NOT_TRACK' });
  });
});
