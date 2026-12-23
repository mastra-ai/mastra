import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { memorySecrets } from '../test-memory.js';
import { reply, resourceId, startTestPlatform } from '../test-server.js';
import { renderApp } from '../test-terminal.js';
import type { TestApp } from '../test-terminal.js';

const keys = { escape: '\x1b', up: '\x1b[A', down: '\x1b[B', ctrlK: '\x0b', ctrlR: '\x12' };
const secrets = [...memorySecrets, 'sk-live-om-secret'];

const apps: TestApp[] = [];
let server: Awaited<ReturnType<typeof startTestPlatform>> | undefined;
afterEach(async () => {
  for (const app of apps.splice(0)) app.unmount();
  await server?.close();
  server = undefined;
});

const frame = (app: TestApp) => stripVTControlCharacters(app.lastFrame() ?? '');
/** The detail pane's text with layout removed, so wrapped values compare whole. */
const detail = (app: TestApp) =>
  frame(app)
    .split('\n')
    .map(line => line.split('│')[2] ?? '')
    .join('')
    .replace(/\s+/g, '');
const since = (app: TestApp, from: number) => app.frames.slice(from).map(stripVTControlCharacters).join('\n');

async function see(app: TestApp, check: () => void) {
  try {
    await vi.waitFor(check);
  } catch (error) {
    throw new Error(`${(error as Error).message}\n\nLast frame:\n${frame(app)}`);
  }
}

async function press(app: TestApp, input: string, expected: string | RegExp) {
  app.stdin.write(input);
  await see(app, () => expect(frame(app)).toMatch(expected));
}

/** Moves the list cursor onto the row whose name matches `name` (a regex fragment). */
async function select(app: TestApp, name: string) {
  // Anchored to the list's edge, so a chart legend naming the same role never matches.
  const row = new RegExp(`│ (▸| )● ${name}`);
  await see(app, () => expect(frame(app)).toMatch(row));
  const lines = frame(app).split('\n');
  const target = lines.findIndex(line => row.test(line));
  const cursor = lines.findIndex(line => /▸●/.test(line));
  const step = target > cursor ? keys.down : keys.up;
  for (let i = 0; i < Math.abs(target - cursor); i++) app.stdin.write(step);
  await see(app, () => expect(frame(app)).toMatch(new RegExp(`▸● ${name}`)));
}

async function openProject() {
  server = await startTestPlatform();
  const app = renderApp({ platform: server.platform, resourceId }, { columns: 120, rows: 40 });
  apps.push(app);
  // Opens on the Workstation section of the first project; Ctrl+A moves to Agents.
  await press(app, '', "doesn't say how to start Mastra Code");
  await press(app, '\x01', 'Managed agents');
  await see(app, () => expect(frame(app)).toContain('Support'));
  return app;
}

async function openMemory() {
  const app = await openProject();
  await press(app, keys.escape, '↑↓ move');
  await press(app, '5', 'Memory instances are listed project-wide');
  await press(app, '\r', /Memory · 3 instances/);
  return { app, memory: server!.memory };
}

describe('Memory', () => {
  it('pages an end user’s threads and a thread’s messages without repeats, hiding reasoning and secrets', async () => {
    const { app, memory } = await openMemory();
    const start = app.frames.length;
    expect(frame(app)).toMatch(/agents\s+ready\s+agents/);
    await select(app, 'staging-chat');
    expect(detail(app)).toContain('Readableoncetheinstanceisready.');
    expect(detail(app)).toContain('Workingmemory');
    expect(detail(app)).toContain('PlatformMemorydoesnotkeepworkingmemory');
    await press(app, '\r', /▸● staging-chat/);

    await select(app, 'chat ');
    await press(app, '\r', 'mem-chat · 20+ threads · page 1, more');
    expect(frame(app)).toContain('Chat 25');
    expect(frame(app)).not.toContain('Chat 5 ');
    await press(app, 'n', 'page 2');
    await see(app, () => expect(frame(app)).toContain('Chat 5 '));
    expect(frame(app)).not.toContain('Chat 25');
    await press(app, 'p', 'page 1, more');

    await press(app, 'f', 'user ›');
    await press(app, 'other-user', 'other-user');
    await press(app, '\r', 'user other-user · 10 threads');
    expect(frame(app)).toContain('Only threads of other-user.');
    expect(frame(app)).not.toContain('local-user');
    await press(app, 'f', 'user ›');
    for (let i = 0; i < 'other-user'.length; i++) app.stdin.write('\x7f');
    await press(app, 'local-user', 'local-user');
    await press(app, '\r', 'user local-user · 15 threads');

    await select(app, 'Chat 1 ');
    expect(detail(app)).toContain('"apiKey":"[redacted]"');
    await press(app, '\r', 'Chat 1 · 20+ messages · page 1, more');
    expect(frame(app)).toContain('Message msg-01');
    await press(app, 'n', '20+ messages · page 2, more');
    await see(app, () => expect(frame(app)).toContain('Message msg-21'));
    expect(frame(app)).toContain('09:30:20');
    expect(frame(app)).not.toContain('09:30:19');
    await press(app, 'n', '5 messages · page 3');
    await see(app, () => expect(frame(app)).toContain('Message msg-41'));
    expect(frame(app)).toContain('09:30:44');
    await press(app, 'p', 'page 2, more');
    await press(app, 'p', 'page 1, more');

    await select(app, 'assistant .*Let me c');
    expect(detail(app)).toContain('Reasoning1part,notshown');
    expect(frame(app)).not.toContain('hidden-reasoning-text');
    await select(app, 'assistant .*\\[tool: l');
    expect(detail(app)).toContain('[tool:lookup]Refundstakefivedays.');
    await select(app, 'user .*My key i');
    expect(detail(app)).toContain('token=[redacted]');

    const drawn = since(app, start);
    for (const secret of secrets) expect(drawn).not.toContain(secret);
    expect(memory.requests().filter(request => !request.startsWith('GET '))).toEqual([]);
  });

  it('follows a conversation into the thread it is stored in, then reads the agent’s observational memory', async () => {
    const app = await openProject();
    const start = app.frames.length;
    await press(app, 'Support', '1 of 2');
    await press(app, '\r', '● Ready');
    await press(app, 'Hello', 'Hello');
    await press(app, '\r', reply);
    await see(app, () => expect(frame(app)).toContain('● Ready'));
    const [threadId] = server!.threads();

    await press(app, '/memory', '/memory');
    await press(app, '\r', `mem-agents › user ${resourceId}`);
    await see(app, () => expect(frame(app)).toMatch(/▸● user .*Hello/));
    expect(frame(app)).toContain(`› ${threadId}`);
    // The thread's shape: a column per message, colored by who spoke.
    expect(frame(app)).toContain('── conversation');
    expect(frame(app)).toMatch(/turns\s+● user 1\s+● assistant 1/);
    expect(frame(app)).toMatch(/length\s+~\d+ words/);
    await press(app, 'g', 'g graphs');
    expect(frame(app)).not.toContain('── conversation');
    await press(app, 'g', '── conversation');
    await select(app, 'assistant ');
    expect(detail(app)).toContain(reply.replace(/\s/g, ''));
    await press(app, 'o', '› Support observations');
    await see(app, () => expect(frame(app)).toMatch(/Generation\s+0 \(initial\)/));

    // Back through the thread list to another user's thread the agent has observed.
    await press(app, keys.escape, '· 2 messages');
    await press(app, keys.escape, /user local-user · \d+ threads?/);
    await press(app, 'f', 'user ›');
    for (let i = 0; i < resourceId.length; i++) app.stdin.write('\x7f');
    await press(app, 'team-user', 'team-user');
    await press(app, '\r', 'user team-user · 1 thread');
    await press(app, '\r', 'messages');
    await press(app, 'o', 'Choose the agent whose observations of this thread to read.');
    await see(app, () => expect(frame(app)).toMatch(/Support\s+observes/));
    expect(frame(app)).toMatch(/Publisher\s+does not observe/);
    await select(app, 'Publisher');
    expect(frame(app)).not.toContain('Enter read');
    await select(app, 'Support');
    await press(app, '\r', '› Support observations');
    await see(app, () => expect(frame(app)).toContain('User asked for a refund for order 1182'));
    expect(frame(app)).toContain('token=[redacted]');
    expect(frame(app)).toMatch(/Tokens\s+24 in observations/);
    expect(frame(app)).toMatch(/Scope\s+thread · thread thread-team/);
    expect(frame(app)).toMatch(/Earlier\s+1 generation kept/);

    server!.memory.fail('observations', 403);
    await press(app, 'r', 'Stale: refresh failed');
    expect(frame(app)).toContain('User asked for a refund for order 1182');
    server!.memory.fail('observations', undefined);

    const drawn = since(app, start);
    for (const secret of secrets) expect(drawn).not.toContain(secret);
    expect(server!.memory.requests().filter(request => !request.startsWith('GET '))).toEqual([]);
  });

  it('tells denied and failed reads apart from an empty thread, and keeps rows when a refresh fails', async () => {
    const { app, memory } = await openMemory();
    await select(app, 'chat ');
    memory.fail('threads', 403);
    await press(app, '\r', 'Access denied');
    memory.fail('threads', undefined);
    await press(app, 'r', 'Chat 25');
    memory.fail('threads', 503);
    await press(app, 'r', 'Stale: refresh failed');
    expect(frame(app)).toContain('Chat 25');
    memory.fail('threads', undefined);
    await press(app, keys.ctrlR, /updated (just now|[0-9].* ago)/);
    await see(app, () => expect(frame(app)).not.toContain('Stale'));
  });

  it('never shows a read that answers after the user moved to another instance', async () => {
    const { app, memory } = await openMemory();
    const resume = memory.hold('threads');
    await select(app, 'chat ');
    await press(app, '\r', 'Loading threads');
    await press(app, keys.escape, /Memory · 3 instances/);
    await select(app, 'agents');
    await press(app, '\r', 'mem-agents');
    const moved = app.frames.length;
    resume();
    await see(app, () => expect(frame(app)).toContain('team-user'));
    expect(since(app, moved)).not.toContain('Chat 25');
  });
});
