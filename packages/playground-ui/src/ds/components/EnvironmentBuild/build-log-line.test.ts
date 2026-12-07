import { describe, expect, it } from 'vitest';
import { parseBuildLogLine } from './build-log-line';

const DIGEST = 'f'.repeat(64);

describe('parseBuildLogLine', () => {
  it('reads an E2B step line: time, level, step and command, without the layer digest', () => {
    expect(
      parseBuildLogLine(`[2026-12-07T18:36:31.123Z] [info] [builder 8/15] RUN gh auth status [${DIGEST}]`),
    ).toEqual({
      kind: 'step',
      at: Date.parse('2026-12-07T18:36:31.123Z'),
      level: 'info',
      label: 'Step 8/15',
      step: { index: '8', total: '15' },
      text: 'RUN gh auth status',
    });
  });

  it('marks a cached step and names the base image', () => {
    expect(parseBuildLogLine(`[info] CACHED [builder 3/15] WORKDIR /workspace [${DIGEST}]`)).toEqual({
      kind: 'step',
      level: 'info',
      label: 'Step 3/15',
      step: { index: '3', total: '15' },
      cached: true,
      text: 'WORKDIR /workspace',
    });
    expect(parseBuildLogLine(`[info] CACHED [base] DEFAULT USER user [${DIGEST}]`)).toEqual({
      kind: 'step',
      level: 'info',
      label: 'Base',
      cached: true,
      text: 'DEFAULT USER user',
    });
  });

  it("reads a command's output under its step, without the stream prefix", () => {
    expect(parseBuildLogLine('[info] [builder 7/15] [stderr]: You are not logged into any GitHub hosts')).toEqual({
      kind: 'stderr',
      level: 'info',
      label: 'Step 7/15',
      step: { index: '7', total: '15' },
      text: 'You are not logged into any GitHub hosts',
    });
    expect(parseBuildLogLine('[info] [builder 7/15] [stdout]: rig-check-4')).toMatchObject({
      kind: 'stdout',
      text: 'rig-check-4',
    });
  });

  it("reads E2B's finishing phases and their output", () => {
    expect(parseBuildLogLine('[info] [certs] [stderr]: rehash: warning: skipping ca-certificates.crt')).toEqual({
      kind: 'stderr',
      level: 'info',
      label: 'Certs',
      text: 'rehash: warning: skipping ca-certificates.crt',
    });
    expect(parseBuildLogLine(`[info] [optimize] Optimizing template [${DIGEST}]`)).toEqual({
      kind: 'step',
      level: 'info',
      label: 'Optimize',
      text: 'Optimizing template',
    });
  });

  it('keeps any other line as written, minus terminal color codes', () => {
    expect(parseBuildLogLine('[error] Build failed: \u001b[31mexit status 1\u001b[0m')).toEqual({
      kind: 'plain',
      level: 'error',
      text: 'Build failed: exit status 1',
    });
    expect(parseBuildLogLine('[debug] Uploading layer: c4d0e9eb [x]')).toEqual({
      kind: 'plain',
      level: 'debug',
      text: 'Uploading layer: c4d0e9eb [x]',
    });
  });
});
