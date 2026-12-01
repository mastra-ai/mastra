import { fileURLToPath } from 'node:url';
import { rollup } from 'rollup';
import type { Plugin } from 'rollup';
import { describe, expect, it } from 'vitest';
import { esbuild } from './plugins/esbuild';

/**
 * `mastra build` bundles the custom-route request-retention helper straight into the
 * app output (the deployer's `mastra-internal-alias` plugin resolves `@mastra/server/*`
 * to real files, it does not externalize them). Both production Rollup passes use a
 * tree-shaking preset — `smallest` for the deployer bundler and `safest` for the
 * external-dependency bundler — and previously dropped the write-only retention, so a
 * client disconnect stopped reaching custom-route handlers after a build (#31937).
 *
 * These tests bundle the real helper twice, once per preset, and assert the retention
 * survives in a way an optimizer cannot remove: the retention object stays observable
 * on the replacement body, which keeps the re-dispatched `request` alive.
 */
const fixturePath = fileURLToPath(new URL('./__fixtures__/custom-route-request-retention.ts', import.meta.url));
const retainRequestSource = fileURLToPath(
  new URL('../../../server/src/server/server-adapter/retain-request.ts', import.meta.url),
);

const TREE_SHAKE_PRESETS = ['smallest', 'safest'] as const;

/** Resolves the fixture's bare specifier to the real `@mastra/server` helper source. */
function retainRequestResolver(): Plugin {
  return {
    name: 'retain-request-resolver',
    resolveId(id) {
      if (id === '@mastra/server/server-adapter/retain-request') {
        return retainRequestSource;
      }
      return null;
    },
  };
}

async function bundleFixture(treeshake: (typeof TREE_SHAKE_PRESETS)[number], format: 'es' | 'cjs'): Promise<string> {
  const bundle = await rollup({
    input: fixturePath,
    treeshake,
    logLevel: 'silent',
    plugins: [retainRequestResolver(), esbuild()],
  });

  try {
    const { output } = await bundle.generate({ format, minifyInternalExports: false });
    return output.map(chunk => ('code' in chunk ? chunk.code : '')).join('\n');
  } finally {
    await bundle.close();
  }
}

/**
 * Evaluates the bundled CommonJS output in-place. A data-URL `import` would have to
 * survive Vitest's module runner; evaluating the already-bundled code directly keeps
 * the test about Rollup's tree-shaking, not the runner's loader.
 */
function evaluateBundle(code: string): {
  wrap: (response: Response, request: Request, signal?: AbortSignal) => Response;
} {
  const module = { exports: {} as Record<string, unknown> };
  const requireStub = () => {
    throw new Error('the bundle must be self-contained');
  };
  new Function('module', 'exports', 'require', code)(module, module.exports, requireStub);
  return module.exports as { wrap: (response: Response, request: Request, signal?: AbortSignal) => Response };
}

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<number[]> {
  const reader = stream.getReader();
  const out: number[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out.push(...value);
  }
  return out;
}

describe('custom-route request retention survives production bundling', () => {
  for (const treeshake of TREE_SHAKE_PRESETS) {
    describe(`treeshake: ${treeshake}`, () => {
      it('keeps the two-argument call and the observable retention on the replacement body', async () => {
        const code = await bundleFixture(treeshake, 'es');

        // The second argument is the re-dispatched request; dropping it was the bug.
        // Match the call inside the wrapper's `signal ? ... : response` conditional, not the
        // function declaration (whose parameter list always has a comma).
        const call = code.match(/signal \? retainRequestWhileBodyIsOpen\(([^)]*)\)/);
        expect(call).not.toBeNull();
        expect(call![1]).toContain(',');
        expect(code).toContain('__mastraRetainedRequest');
      });

      it('retains the request, preserves metadata and chunks, and releases on EOF', async () => {
        const { wrap } = evaluateBundle(await bundleFixture(treeshake, 'cjs'));

        const request = new Request('http://localhost/custom-route');
        const controller = new AbortController();
        const response = new Response(streamOf([new Uint8Array([1]), new Uint8Array([2, 3])]), {
          status: 206,
          statusText: 'Partial Content',
          headers: { 'x-test': 'yes' },
        });

        const result = wrap(response, request, controller.signal);
        expect(result).not.toBe(response);
        expect(result.status).toBe(206);
        expect(result.statusText).toBe('Partial Content');
        expect(result.headers.get('x-test')).toBe('yes');

        const body = result.body!;
        const descriptor = Object.getOwnPropertyDescriptor(body, '__mastraRetainedRequest');
        expect(descriptor).toBeDefined();
        expect(descriptor!.enumerable).toBe(false);
        expect(Object.keys(body)).not.toContain('__mastraRetainedRequest');

        const retained = descriptor!.value as { request?: Request };
        expect(retained.request).toBe(request);

        expect(await readAll(body)).toEqual([1, 2, 3]);
        expect(retained.request).toBeUndefined();
      });

      it('releases the request when the body errors and when it is cancelled', async () => {
        const { wrap } = evaluateBundle(await bundleFixture(treeshake, 'cjs'));
        const controller = new AbortController();

        const failing = new ReadableStream<Uint8Array>({
          pull(streamController) {
            streamController.error(new Error('body exploded'));
          },
        });
        const errorResult = wrap(new Response(failing), new Request('http://localhost/error'), controller.signal);
        const errorRetained = Object.getOwnPropertyDescriptor(errorResult.body!, '__mastraRetainedRequest')!.value as {
          request?: Request;
        };
        await expect(errorResult.body!.getReader().read()).rejects.toThrow('body exploded');
        expect(errorRetained.request).toBeUndefined();

        const cancelResult = wrap(
          new Response(streamOf([new Uint8Array([9])])),
          new Request('http://localhost/cancel'),
          controller.signal,
        );
        const cancelRetained = Object.getOwnPropertyDescriptor(cancelResult.body!, '__mastraRetainedRequest')!
          .value as { request?: Request };
        await cancelResult.body!.cancel();
        expect(cancelRetained.request).toBeUndefined();
      });

      it('passes through unchanged when there is no body or no signal', async () => {
        const { wrap } = evaluateBundle(await bundleFixture(treeshake, 'cjs'));
        const controller = new AbortController();
        const request = new Request('http://localhost/passthrough');

        const bodyless = new Response(null, { status: 204 });
        expect(wrap(bodyless, request, controller.signal)).toBe(bodyless);

        const streamed = new Response(streamOf([new Uint8Array([7])]));
        expect(wrap(streamed, request, undefined)).toBe(streamed);
      });
    });
  }
});
