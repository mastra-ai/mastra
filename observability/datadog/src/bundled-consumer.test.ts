import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';

/**
 * Bundles a small app that uses the built package the way a deployed app does
 * (esbuild, `dd-trace` external), runs it in its own process and returns what
 * it printed.
 */
async function runBundledApp(format: 'cjs' | 'esm', source: string): Promise<any> {
  // Inside the package, so the app resolves `@mastra/datadog` and `dd-trace` as an installed app does.
  const directory = await mkdtemp(join(import.meta.dirname, '.bundled-consumer-'));
  try {
    const entry = join(directory, 'app.mjs');
    const outfile = join(directory, format === 'cjs' ? 'bundle.cjs' : 'bundle.mjs');
    await writeFile(entry, source);
    await build({
      entryPoints: [entry],
      outfile,
      bundle: true,
      format,
      platform: 'node',
      external: ['dd-trace'],
      logLevel: 'silent',
      // An ESM bundle needs `require` for the CommonJS dependencies that esbuild bundles into it.
      ...(format === 'esm'
        ? {
            banner: {
              js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
            },
          }
        : {}),
    });
    const stdout = execFileSync(process.execPath, [outfile], {
      encoding: 'utf8',
      env: { ...process.env, DD_TRACE_STARTUP_LOGS: 'false' },
    });
    return JSON.parse(stdout.trim().split('\n').at(-1)!);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe.each(['cjs', 'esm'] as const)('app bundled to %s with esbuild', format => {
  // Technical: `import.meta.url` is undefined in a CommonJS bundle, so a module-level
  // `createRequire(import.meta.url)` threw when the app imported the package. (#33186)
  it('starts when the app only uses the exporter', async () => {
    const result = await runBundledApp(
      format,
      `import { DatadogExporter } from '@mastra/datadog';
       console.log(JSON.stringify({ exporter: typeof DatadogExporter }));
       process.exit(0);`,
    );

    expect(result).toEqual({ exporter: 'function' });
  }, 120_000);

  it('nests LLM spans that dd-trace creates inside a Mastra span under that span', async () => {
    const result = await runBundledApp(
      format,
      `import { createRequire } from 'node:module';
       import tracer from 'dd-trace';
       import { DatadogBridge } from '@mastra/datadog';

       // Capture the events dd-trace would send, without network I/O.
       const require = createRequire(${JSON.stringify(join(import.meta.dirname, 'app.js'))});
       const SpanWriter = require('dd-trace/packages/dd-trace/src/llmobs/writers/spans.js');
       const events = [];
       SpanWriter.prototype.append = function (event) { events.push(event); return true; };
       SpanWriter.prototype.flush = function () {};

       const logger = { debug() {}, info() {}, warn() {}, error() {} };
       const bridge = new DatadogBridge({ mlApp: 'bundled', apiKey: 'fake-key', agentless: true, logger });
       const ids = bridge.createSpan({ name: 'weather tool', type: 'tool_call' });
       bridge.executeInContextSync(ids.spanId, () => tracer.llmobs.trace({ kind: 'llm', name: 'model call' }, () => {}));

       const modelCall = events.find(event => event.name === 'model call');
       console.log(JSON.stringify({
         parentId: modelCall.parent_id,
         toolSpanId: BigInt('0x' + ids.spanId).toString(),
       }));
       process.exit(0);`,
    );

    expect(result.toolSpanId).toMatch(/^[1-9]\d*$/);
    expect(result.parentId).toBe(result.toolSpanId);
  }, 120_000);
});
