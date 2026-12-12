import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { Conversation, cleanupDrivers, filler, startDriver } from '../../__tests__/test-utils/turn.js';
import type { Driver, DriverOptions, RegisteredTool } from '../../__tests__/test-utils/turn.js';
import { resourceIdOf } from '../mirror.js';

// The recall tool on the real runtime, LibSQL, mirror, engine and turn driver; OpenCode and the
// Observer and Reflector models are scripted.

function gone(id: string): string {
  return `No message ${id} is stored for this session; a revert may have removed it. Call recall without a cursor and with anchor "end" to browse the most recent messages.`;
}

const NOT_RECORDED =
  'Recall is not available yet: memory has not recorded this session. Answer from the conversation as it is.';
const FINAL = ' Do not call recall again in this session.';

let driver: Driver | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  const violations = driver?.violations ?? [];
  await driver?.close();
  driver = undefined;
  expect(violations).toEqual([]);
});

afterAll(() => cleanupDrivers());

async function start(options: DriverOptions = {}): Promise<Driver> {
  driver = await startDriver(options);
  return driver;
}

function added(event: { system: Array<{ text: string }> }): string[] {
  return event.system.slice(1).map(part => part.text);
}

async function recall(d: Driver, sessionID: string, input: Record<string, unknown>): Promise<string> {
  const tool = d.tools.get('recall') as RegisteredTool;
  const result = await tool.execute(input, { sessionID });
  return result.content as string;
}

function paging(text: string): Record<string, unknown> {
  return JSON.parse(text.slice(text.lastIndexOf('\n') + 1)) as Record<string, unknown>;
}

function shown(text: string): string[] {
  return [...text.matchAll(/^\*\*(?:user|assistant)[^*]*\*\* \[([^\]]+)\]:/gm)].map(match => match[1]!);
}

async function ranges(d: Driver, sessionID: string): Promise<Array<[string, string]>> {
  const record = await d.runtime.engine(sessionID).getRecord(sessionID, resourceIdOf(sessionID));
  return [
    ...(record?.activeObservations ?? '').matchAll(/<observation-group id="[^"]+" range="([^":]+):([^"]+)"/g),
  ].map(match => [match[1]!, match[2]!]);
}

// The second call passes the blocking threshold and observes the first turn before it returns.
async function observedSession(d: Driver, sessionID: string, chat = new Conversation()) {
  const user = chat.user('Explain the build.');
  const read = chat.tools([{ name: 'read', output: filler('OLDREAD', 2_500) }], 'Reading the build file.');
  const answer = chat.reply(filler('OLDANSWER', 300));
  const next = chat.user('Now fix the date test.');
  await d.call(sessionID, chat.messages);
  chat.tools([{ name: 'read', output: filler('BIGREAD', 9_000) }]);
  const event = await d.call(sessionID, chat.messages);
  return { chat, user, read, answer, next, event };
}

describe('recall tool', () => {
  it('reads the messages behind an observation range and pages through them', async () => {
    const d = await start();
    const session = await observedSession(d, 'ses_recall');
    const [[first, last]] = (await ranges(d, 'ses_recall')) as [[string, string]];
    expect(first).toBe(session.user);

    const text = await recall(d, 'ses_recall', { cursor: first });
    const page = await recall(d, 'ses_recall', { cursor: session.user, limit: 1, page: 2 });
    const back = await recall(d, 'ses_recall', { cursor: session.next, limit: 1, page: -1 });

    expect(shown(text)[0]).toBe(session.read);
    expect(shown(text)).toContain(last);
    expect(text).toContain('[Tool Result: read]');
    expect(paging(text)).toMatchObject({ cursor: first, page: 1 });
    expect(shown(page)).toEqual([session.answer]);
    expect(paging(page)).toMatchObject({ hasPrevPage: true });
    expect(shown(back)).toEqual([session.answer]);
  });

  it("answers a reverted cursor and another session's id the same way", async () => {
    const d = await start();
    const session = await observedSession(d, 'ses_unknown');
    const otherChat = new Conversation();
    for (let i = 0; i < 50; i += 1) otherChat.id();
    await observedSession(d, 'ses_other', otherChat);
    const foreign = (await d.rows('ses_other'))[0]!.id;
    // A revert removes units while group ranges still name them.
    await d.runtime.mirror.removeFrom('ses_unknown', session.next);

    expect(await recall(d, 'ses_unknown', { cursor: session.next })).toBe(gone(session.next));
    expect(await recall(d, 'ses_unknown', { cursor: foreign })).toBe(gone(foreign));
  });

  it('refuses for sessions memory does not manage, without keeping state for unknown ones', async () => {
    const d = await start({ parents: { ses_child: 'ses_parent' } });
    const child = new Conversation();
    child.user('Search the code.');
    await d.call('ses_child', child.messages);
    const pasted = new Conversation();
    pasted.user(filler('PASTED', 9_000));
    await d.call('ses_backlog', pasted.messages);
    d.storage.set('session/ses_disabled', { managed: false, reason: 'disabled' });
    // A session cleared since its last turn is undecided, not off.
    await observedSession(d, 'ses_cleared');
    await d.runtime.clearSession('ses_cleared');
    const session = vi.spyOn(d.runtime, 'session');

    const cases: Array<[string, string]> = [
      ['ses_child', `Recall is not available in this session: memory does not record subagent sessions.${FINAL}`],
      ['ses_disabled', `Recall is not available: memory is off for this session.${FINAL}`],
      [
        'ses_backlog',
        "Recall is not available yet: memory has not read this session's earlier messages. Only the user can start that, with the /memory attach command.",
      ],
      ['ses_cleared', NOT_RECORDED],
      ['ses_never', NOT_RECORDED],
    ];
    for (const [sessionID, text] of cases) expect(await recall(d, sessionID, {})).toBe(text);
    expect(session.mock.calls.map(([id]) => id)).not.toContain('ses_never');
  });

  it('leaves the checkpoints the plugin wrote out of what the model reads', async () => {
    const d = await start({ messageTokens: 50_000 });
    const chat = new Conversation();
    const before = chat.user('Map the build.');
    await d.call('ses_checkpoint', chat.messages);
    const checkpoint = chat.user('Summary of earlier work.', { 'mastra-om': { cursor: 1 } });
    const after = chat.user('Continue mapping.');
    await d.call('ses_checkpoint', chat.messages);

    const text = await recall(d, 'ses_checkpoint', {});

    expect(shown(text)).toEqual([before, after]);
    expect(await recall(d, 'ses_checkpoint', { cursor: checkpoint, partIndex: 0 })).toBe(gone(checkpoint));
  });

  it('strips the group tags of a session observed with recall on once recall is turned off', async () => {
    const on = await start();
    const session = await observedSession(on, 'ses_turned_off');
    expect((await ranges(on, 'ses_turned_off')).length).toBeGreaterThan(0);
    expect(on.violations).toEqual([]);
    await on.close();

    const d = await start({ restartOf: on, recall: false });
    session.chat.reply('Fixed.');
    session.chat.user('Thanks. Now update the changelog.');
    const first = await d.call('ses_turned_off', session.chat.messages);
    const second = await d.call('ses_turned_off', session.chat.messages);

    expect(d.tools.has('recall')).toBe(false);
    const text = added(first).join('\n');
    expect(text).toContain('Observer note');
    expect(text).not.toContain('<observation-group');
    expect(text).not.toContain('## Recall');
    expect(added(second)).toEqual(added(first));
  });
});
