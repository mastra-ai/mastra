// SPIKE: run the stand-in as a process for curl smoke tests and the scratch app.
// Usage: pnpm exec tsx src/datasets/remote-storage.standin.main.ts [--libsql file:./standin.db] [--port 4500]
import { InMemoryStore } from '@mastra/core/storage';
import { LibSQLStore } from '@mastra/libsql';
import { startStandin } from './remote-storage.standin';

const argv = process.argv.slice(2);
const flag = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

const libsqlUrl = flag('--libsql');
const storage = libsqlUrl ? new LibSQLStore({ id: 'standin', url: libsqlUrl }) : new InMemoryStore();
await storage.init();
const standin = await startStandin({
  storage,
  port: Number(flag('--port') ?? 4500),
  readOnlyToken: process.env.STANDIN_READONLY_TOKEN ?? 'readonly',
});
console.info(`stand-in listening on ${standin.url} (${libsqlUrl ? `libsql ${libsqlUrl}` : 'in-memory'})`);
