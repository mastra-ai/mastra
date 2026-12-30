/**
 * Preloaded with `node --import` by zod-v3.test.ts. Gives workspace packages that take `zod` as a peer
 * dependency zod 3, the way a project with zod 3 installed does. Everything else keeps the zod it declares.
 */
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const zodPeerPackages = JSON.parse(process.env.ZOD_PEER_PACKAGE_DIRS).map(dir => `${pathToFileURL(dir).href}/dist/`);

registerHooks({
  resolve(specifier, context, nextResolve) {
    const isZod = specifier === 'zod' || specifier.startsWith('zod/');
    if (!isZod || !zodPeerPackages.some(dist => context.parentURL?.startsWith(dist))) {
      return nextResolve(specifier, context);
    }
    return nextResolve(specifier.replace('zod', 'zod-v3'), { ...context, parentURL: import.meta.url });
  },
});
