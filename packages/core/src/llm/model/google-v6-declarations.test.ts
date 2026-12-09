import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

// Core re-exports GoogleGenerativeAIProviderOptions, so it ships @ai-sdk/google v6's declarations in
// dist/_types. Upstream, usageMetadata has a JSONType string index next to optional properties, which
// strict TypeScript rejects (TS2411) for any consumer without skipLibCheck. A pnpm patch fixes it.

const require = createRequire(import.meta.url);
const tsc = path.join(path.dirname(require.resolve('typescript/package.json')), 'bin/tsc');
const googleDts = fs.realpathSync(
  path.join(path.dirname(require.resolve('@ai-sdk/google-v6/package.json')), 'dist/index.d.ts'),
);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'core-google-dts-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('@ai-sdk/google v6 declarations', () => {
  it('type-check under strict without skipLibCheck', () => {
    fs.writeFileSync(
      path.join(tmp, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          skipLibCheck: false,
          noEmit: true,
          module: 'ES2022',
          target: 'ES2022',
          moduleResolution: 'bundler',
          types: [],
        },
        files: [googleDts],
      }),
    );

    let output: string;
    try {
      output = execFileSync(process.execPath, [tsc, '-p', tmp, '--pretty', 'false', '--listFiles'], {
        cwd: tmp,
        encoding: 'utf-8',
      });
    } catch (error) {
      // Dependencies of the declaration (provider-utils, provider) report unrelated errors here,
      // such as a missing Buffer without @types/node; only the Google file is under test.
      output = (error as { stdout: string }).stdout;
    }

    const lines = output.split('\n');
    expect(lines.map(line => path.resolve(tmp, line.trim()))).toContain(googleDts);
    const googleErrors = lines.filter(
      line => /error TS\d+/.test(line) && path.resolve(tmp, line.replace(/\(\d+,\d+\): error.*$/, '')) === googleDts,
    );
    expect(googleErrors).toEqual([]);
  });
});
