import { describe, expect, it } from 'vitest';
import { parseTelemetryDisabled } from './opt-out';

describe('parseTelemetryDisabled', () => {
  it.each(['1', 'true', 'TRUE', 'yes', ' Yes ', '\ttrue\n'])('treats %j as disabled', value => {
    expect(parseTelemetryDisabled(value)).toBe(true);
  });

  it.each([undefined, null, '', '   ', '0', 'false', 'no', 'off', 'on', '2'])('treats %j as enabled', value => {
    expect(parseTelemetryDisabled(value)).toBe(false);
  });
});
