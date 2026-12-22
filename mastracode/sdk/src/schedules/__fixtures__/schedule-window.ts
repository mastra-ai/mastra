/**
 * One Mastra Code window in its own process: selects a thread, waits for `go`
 * on stdin, then prints `fired <id>` for each delivered schedule. The clock is
 * shifted so the next minute boundary is a few seconds away.
 */
import { LibSQLStore } from '@mastra/libsql';
import { ActiveThreadScheduler } from '../store.js';

const [url, consentDir, threadId] = process.argv.slice(2) as [string, string, string];
const store = new LibSQLStore({ id: `window-${process.pid}`, url });
await store.init();
const scheduler = new ActiveThreadScheduler({
  schedules: await store.getStore('schedules'),
  consentDir,
  projectPath: '/project',
  isSelected: target => target.threadId === threadId,
  assemblePrompt: async schedule => ({ prompt: schedule.prompt! }),
  deliver: async schedule => {
    process.stdout.write(`fired ${schedule.id}\n`);
  },
  onError: error => process.stderr.write(`${String(error)}\n`),
});
process.stdin.once('data', data => {
  // Both windows get the same offset, so their timers reach the same boundary together.
  const offset = Number(String(data));
  const now = Date.now.bind(Date);
  Date.now = () => now() + offset;
  scheduler.activate(threadId, 'project');
  process.stdout.write('armed\n');
});
process.stdout.write('ready\n');
