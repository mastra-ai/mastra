import { describe, expect, it } from 'vitest';

import { argsSoFar, streamedArgs } from './streamed-args';

describe('streamedArgs', () => {
  it('reads the arguments wherever the text stops, without showing half an escape', () => {
    const whole = JSON.stringify({ path: 'src/a.ts', new_string: 'say("hi")\n\tété \u2028 done' });
    const wanted = 'say("hi")\n\tété \u2028 done';

    for (let length = 1; length <= whole.length; length++) {
      const { strings, writing } = streamedArgs(whole.slice(0, length));
      expect(wanted.startsWith(strings.new_string ?? '')).toBe(true);
      expect(strings.path === undefined || writing === 'path' || strings.path === 'src/a.ts').toBe(true);
    }
    expect(streamedArgs(whole)).toEqual({ strings: { path: 'src/a.ts', new_string: wanted } });
  });

  it('waits for the rest of a character written as a code', () => {
    expect(streamedArgs('{"text":"caf\\u00e').strings.text).toBe('caf');
    expect(streamedArgs('{"text":"caf\\u00e9').strings.text).toBe('café');
    expect(streamedArgs('{"text":"line\\').strings.text).toBe('line');
  });

  it("does not take a path nested in another argument for the call's own", () => {
    expect(streamedArgs('{"options":{"path":"wrong","at":[1,"}"]},"path":"right"').strings).toEqual({ path: 'right' });
    expect(streamedArgs('{"options":{"path":"wrong').strings).toEqual({});
  });
});

describe('argsSoFar', () => {
  it('leaves out the argument still being written, so nobody reads half a path', () => {
    expect(argsSoFar({ args: undefined, argsText: '{"path":"src/use-ch' })).toEqual({});
    expect(argsSoFar({ args: undefined, argsText: '{"path":"src/use-chat.ts","old_string":"a' })).toEqual({
      path: 'src/use-chat.ts',
    });
  });

  it('keeps the parsed arguments once the call has them', () => {
    expect(argsSoFar({ args: { path: 'a.ts', limit: 3 }, argsText: '{"path":"b.ts"' })).toEqual({
      path: 'a.ts',
      limit: 3,
    });
  });
});
