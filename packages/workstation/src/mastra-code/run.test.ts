import { describe, expect, it } from 'vitest';
import { loadMastraCode, MastraCodeMissingError } from './run.js';

function moduleError(message: string, code: string) {
  return Object.assign(new Error(message), { code });
}

describe('loadMastraCode', () => {
  it('says Mastra Code is not installed, and how to install it, when the package is missing', async () => {
    const missing = moduleError(
      "Cannot find package 'mastracode' imported from /app/node_modules/@mastra/workstation/dist/index.js",
      'ERR_MODULE_NOT_FOUND',
    );
    const loading = loadMastraCode(() => Promise.reject(missing));
    await expect(loading).rejects.toBeInstanceOf(MastraCodeMissingError);
    await expect(loading).rejects.toThrow('Mastra Code is not installed');
    await expect(loading).rejects.toThrow('npm install mastracode');
    await expect(loading).rejects.toMatchObject({ cause: missing });
  });

  it('treats a missing CommonJS require of Mastra Code the same way', async () => {
    const missing = moduleError("Cannot find module 'mastracode/run-tui'", 'MODULE_NOT_FOUND');
    await expect(loadMastraCode(() => Promise.reject(missing))).rejects.toBeInstanceOf(MastraCodeMissingError);
  });

  it('rethrows a module missing inside an installed Mastra Code unchanged', async () => {
    const inner = moduleError(
      "Cannot find package 'some-dependency' imported from /app/node_modules/mastracode/dist/run-tui.js",
      'ERR_MODULE_NOT_FOUND',
    );
    await expect(loadMastraCode(() => Promise.reject(inner))).rejects.toBe(inner);
  });

  it('rethrows any other failure unchanged', async () => {
    const failure = new TypeError('boom');
    await expect(loadMastraCode(() => Promise.reject(failure))).rejects.toBe(failure);
  });
});
