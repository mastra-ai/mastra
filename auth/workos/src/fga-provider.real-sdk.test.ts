import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const probePath = fileURLToPath(new URL('./test-utils/fga-real-sdk-probe.ts', import.meta.url));

async function runProbe(scenario: 'retry' | 'timeout') {
  const { stdout } = await execFileAsync(process.execPath, ['--import', 'tsx', probePath, scenario], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
  });

  return JSON.parse(stdout) as { requestCount: number; elapsedMs: number; errorMessage: string };
}

describe('MastraFGAWorkos real SDK client options', () => {
  it('disables WorkOS retries when maxRetries is zero', async () => {
    const result = await runProbe('retry');

    expect(result.requestCount).toBe(1);
    expect(result.errorMessage).toBeTruthy();
  });

  it('aborts stalled WorkOS requests at the configured timeout', async () => {
    const result = await runProbe('timeout');

    expect(result.requestCount).toBe(1);
    expect(result.elapsedMs).toBeLessThan(500);
    expect(result.errorMessage).toContain('Request timeout');
  });
});
