import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectId, resourceId, startTestPlatform } from '../test-server.js';
import { renderApp } from '../test-terminal.js';
import type { TestApp } from '../test-terminal.js';

const keys = {
  escape: '\x1b',
  up: '\x1b[A',
  down: '\x1b[B',
  ctrlE: '\x05',
  ctrlS: '\x13',
  end: '\x1b[F',
  ctrlR: '\x12',
};
const FIELDS = ['Name', 'Description', 'Instructions', 'Model', 'Connections', 'Skills', 'Built-in tools', 'Code mode'];

const apps: TestApp[] = [];
let server: Awaited<ReturnType<typeof startTestPlatform>> | undefined;
afterEach(async () => {
  for (const app of apps.splice(0)) app.unmount();
  await server?.close();
  server = undefined;
});

const frame = (app: TestApp) => stripVTControlCharacters(app.lastFrame() ?? '');
/** The editor's right-hand pane (after the rail and the field list), one entry per row. */
const pane = (app: TestApp) =>
  frame(app)
    .split('\n')
    .map(line => line.split(' │ ')[2] ?? '');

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

/** Puts the field cursor on `label`. */
async function field(app: TestApp, label: string) {
  const current = FIELDS.findIndex(name => new RegExp(`▸(● | {2})${name}`).test(frame(app)));
  const target = FIELDS.indexOf(label);
  for (let i = 0; i < Math.abs(target - current); i++) app.stdin.write(target > current ? keys.down : keys.up);
  await see(app, () => expect(frame(app)).toMatch(new RegExp(`▸(● | {2})${label}`)));
}

/** Puts the pane's cursor (a picker choice or an instruction block) on the row matching `row`. */
async function choose(app: TestApp, row: RegExp) {
  await see(app, () => expect(pane(app).some(line => row.test(line))).toBe(true));
  const lines = pane(app);
  const target = lines.findIndex(line => row.test(line));
  const cursor = lines.findIndex(line => line.startsWith('▸'));
  // Each choice and block takes two rows.
  const steps = (target - cursor) / 2;
  for (let i = 0; i < Math.abs(steps); i++) app.stdin.write(steps > 0 ? keys.down : keys.up);
  await see(app, () => expect(pane(app).find(line => line.startsWith('▸'))).toMatch(row));
}

/** Opens the agent named `name` straight into its configuration from the Agents list. */
async function openConfig(name: string) {
  server = await startTestPlatform();
  const app = renderApp({ platform: server.platform, resourceId }, { columns: 120, rows: 40 });
  apps.push(app);
  // Opens on the Workstation section of the first project; Ctrl+A moves to Agents.
  await press(app, '', "doesn't say how to start Mastra Code");
  await press(app, '\x01', 'Managed agents');
  await see(app, () => expect(frame(app)).toContain(name));
  app.stdin.write(name.slice(0, 3));
  await press(app, keys.ctrlE, `${name} · configuration · saved`);
  return { app, config: server.agentConfig, sdk: server.platform.getProject(projectId) };
}

const read = async (sdk: Awaited<ReturnType<typeof openConfig>>['sdk'], agentId: string) =>
  (await sdk.getAgent(agentId)).configuration.read();

describe('Agent configuration', () => {
  it('shows stored values beside the choices, and keeps unavailable attachments visible', async () => {
    const { app } = await openConfig('Support');
    expect(frame(app)).toMatch(/Instructions\s+│/);
    expect(frame(app)).toContain('3 blocks');
    await see(app, () => expect(frame(app)).toContain('2 attached · 1 unavailable'));
    // A skill named by its own id is still a stored skill, not a gone one.
    await see(app, () => expect(frame(app)).toContain('3 attached · 1 gone'));
    expect(frame(app)).toContain('Esc back to chat');
    expect(frame(app)).not.toContain('Tab threads · Ctrl+N new thread');

    await field(app, 'Instructions');
    const instructions = pane(app).join('\n');
    expect(instructions).toContain('2. prompt block reference');
    expect(instructions).toContain('3. snippet (kept as stored)');
    expect(instructions).toContain('Resolved, as the agent runs it (read-only)');
    expect(instructions).toContain('Be warm and concise.');

    await field(app, 'Connections');
    await see(app, () => expect(pane(app).join('\n')).toContain('conn-retired'));
    expect(pane(app).join('\n')).toContain('unavailable: inactive or removed');
    await field(app, 'Skills');
    await see(app, () => expect(pane(app).join('\n')).toContain('gone: no longer a stored skill'));
    await field(app, 'Built-in tools');
    expect(pane(app).join('\n')).toContain('The Platform’s defaults; no list is stored.');
  });

  it('reviews a draft, cancels without writing, then saves only the touched field and reads it back', async () => {
    const { app, config, sdk } = await openConfig('Support');
    const stored = structuredClone(config.stored.get('support')!);
    await field(app, 'Description');
    await press(app, '\r', 'Enter new line · Esc done');
    app.stdin.write(keys.end);
    await press(app, ' by email', 'by email');
    await press(app, keys.escape, /1 unsaved change[\s\S]*Ctrl\+S review & save/);
    await press(app, keys.ctrlS, 'Review changes');
    expect(frame(app)).toContain('- Answers customer questions');
    expect(frame(app)).toContain('+ Answers customer questions by email');
    // Enter never saves; n backs out without a write.
    app.stdin.write('\r');
    await press(app, 'n', 'Ctrl+S review & save');
    expect(config.patches()).toEqual([]);
    await press(app, 'u', 'Support · configuration · saved');

    await press(app, '\r', 'Enter new line · Esc done');
    app.stdin.write(keys.end);
    await press(app, ' by email', 'by email');
    await press(app, keys.escape, /1 unsaved change[\s\S]*Ctrl\+S review & save/);
    await press(app, keys.ctrlS, 'Review changes');
    await press(app, 'y', /Saved description; showing the configuration read back/);
    expect(config.patches()).toEqual([
      { agentId: 'support', body: { description: 'Answers customer questions by email' } },
    ]);

    const after = await read(sdk, 'support');
    expect(after.description).toBe('Answers customer questions by email');
    // The blocks, the reference's rules and the unknown snippet survive untouched.
    expect(after.instructions).toEqual(stored.instructions);
    expect(config.stored.get('support')!.instructions).toEqual(stored.instructions);
  });

  it('edits a text block and reorders blocks while keeping the reference and unknown block as stored', async () => {
    const { app, config, sdk } = await openConfig('Support');
    const [text, reference, snippet] = config.stored.get('support')!.instructions as unknown[];
    await field(app, 'Instructions');
    await press(app, '\r', 'Instruction blocks, in order');

    await choose(app, /3\. snippet/);
    await press(app, '\r', "which this workspace can't edit; it is kept exactly as stored");
    await choose(app, /1\. text/);
    await press(app, '\r', 'Block 1 · text');
    app.stdin.write(keys.end);
    await press(app, ' Be brief.', 'Be brief.');
    await press(app, keys.escape, 'Instruction blocks, in order');
    await press(app, ']', /▸ 2\. text/);
    await press(app, keys.escape, 'Ctrl+S review & save');

    await press(app, keys.ctrlS, 'Review changes');
    await press(app, 'y', 'Saved instructions');
    expect(config.patches()).toHaveLength(1);
    expect(Object.keys(config.patches()[0]!.body)).toEqual(['instructions']);

    const after = await read(sdk, 'support');
    expect(after.instructions).toEqual([
      reference,
      { ...(text as object), content: 'Help the user. Be brief.' },
      snippet,
    ]);
    expect(after.resolvedInstructions).toBe('Be warm and concise.\n\nHelp the user. Be brief.');
    await field(app, 'Instructions');
    await see(app, () => expect(pane(app).join('\n')).toContain('Help the user. Be brief.'));
  });

  it('round-trips every field of a plain-text agent', async () => {
    const { app, config, sdk } = await openConfig('Publisher');

    await press(app, '\r', 'Enter done · Esc cancel');
    app.stdin.write('\x7f'.repeat(9));
    app.stdin.write('Publisher Prime');
    await press(app, '\r', /▸● Name/);
    await field(app, 'Instructions');
    await press(app, '\r', 'Enter new line · Esc done');
    app.stdin.write(keys.end);
    app.stdin.write('\r');
    await press(app, 'Ask twice.', 'Ask twice.');
    await press(app, keys.escape, /2 unsaved changes[\s\S]*Ctrl\+S review & save/);

    await field(app, 'Model');
    await press(app, '\r', '↑↓ model · Enter choose');
    await choose(app, /google\/gemini-2\.5-flash/);
    await press(app, '\r', '3 unsaved changes');

    await field(app, 'Skills');
    await press(app, '\r', 'Stored skills · page 1');
    await choose(app, /\[ \] Refunds/);
    await press(app, ' ', /▸ \[x\] Refunds/);
    await press(app, '\r', '4 unsaved changes');

    await field(app, 'Built-in tools');
    await press(app, '\r', /▸ \[ \] Agents · List agents/);
    await press(app, ' ', /▸ \[x\] Agents · List agents/);
    await choose(app, /\[x\] Web · Web search/);
    await press(app, ' ', /▸ \[ \] Web · Web search/);
    await press(app, '\r', '5 unsaved changes');

    await field(app, 'Code mode');
    await press(app, ' ', '6 unsaved changes');
    await press(app, keys.ctrlS, 'Review changes');
    await press(app, 'y', 'Saved name, instructions, model, skills, built-in tools, code mode');
    await see(app, () => expect(frame(app)).toContain('Publisher Prime · configuration · saved'));

    expect(config.patches()).toEqual([
      {
        agentId: 'publisher',
        body: {
          name: 'Publisher Prime',
          instructions: 'Publish only with approval.\nAsk twice.',
          model: { provider: 'mastra', name: 'google/gemini-2.5-flash' },
          skillIds: ['sk_refunds'],
          builtinTools: ['list_agents'],
          codeMode: true,
        },
      },
    ]);
    const after = await read(sdk, 'publisher');
    expect(after).toMatchObject({
      name: 'Publisher Prime',
      instructions: 'Publish only with approval.\nAsk twice.',
      model: 'google/gemini-2.5-flash',
      skills: [{ id: 'sk_refunds' }],
      builtinTools: ['list_agents'],
      codeMode: true,
      connectionIds: [],
    });
  });

  it('attaches a project connection only after removing an unavailable one, and the agent gains its tools', async () => {
    const { app, config, sdk } = await openConfig('Support');
    await field(app, 'Connections');
    await press(app, '\r', 'Project-wide connections');
    // Only project-wide accounts can be attached; personal and agent-owned ones are not offered.
    expect(pane(app).join('\n')).toMatch(/slack · Acme Slack/);
    for (const owned of ['me@acme.test', 'support-bot', 'publisher-bot', 'other@acme.test'])
      expect(pane(app).join('\n')).not.toContain(owned);
    await choose(app, /\[x\] conn-retired/);
    await press(app, ' ', /▸ \[ \] conn-retired/);
    await press(app, ' ', /▸ \[ \] conn-retired/);
    expect(frame(app)).toContain('conn-retired is unavailable: inactive or removed; it can only be removed.');
    await choose(app, /\[ \] slack/);
    await press(app, ' ', /▸ \[x\] slack/);
    await press(app, '\r', '1 unsaved change');
    await press(app, keys.ctrlS, 'Review changes');
    expect(frame(app)).toContain('- conn-retired');
    await press(app, 'y', 'Saved connections');

    expect(config.patches()[0]!.body).toEqual({ connectionIds: ['conn-linear', 'conn-slack'] });
    const after = await read(sdk, 'support');
    expect(after.connectionIds).toEqual(['conn-linear', 'conn-slack']);
    expect(after.tools).toContain('slack_search');
    await see(app, () => expect(pane(app).join('\n')).toContain('slack_search'));
  });

  it('refuses a save over a field changed on the Platform, and keeps the draft over the reloaded values', async () => {
    const { app, config } = await openConfig('Support');
    await press(app, '\r', 'Enter done · Esc cancel');
    app.stdin.write(' Desk');
    await press(app, '\r', '1 unsaved change');
    config.edit('support', { name: 'Helpdesk', description: 'Changed elsewhere' });
    await press(app, keys.ctrlS, 'Review changes');
    await press(app, 'y', 'Not saved: name changed on the Platform since you loaded it');
    expect(config.patches()).toEqual([]);

    await press(app, 'r', 'Loaded the Platform’s values; your draft is kept on top');
    expect(frame(app)).toContain('Helpdesk · configuration · 1 unsaved change');
    expect(pane(app).join('\n')).toContain('Support Desk');
    await field(app, 'Description');
    expect(pane(app).join('\n')).toContain('Changed elsewhere');
    await press(app, keys.ctrlS, 'Review changes');
    expect(frame(app)).toContain('- Helpdesk');
    await press(app, 'y', 'Saved name');
    expect(config.patches()).toEqual([{ agentId: 'support', body: { name: 'Support Desk' } }]);
  });

  it("drops a refused save's snapshot once a refresh reads newer values", async () => {
    const { app, config } = await openConfig('Support');
    await press(app, '\r', 'Enter done · Esc cancel');
    app.stdin.write(' Desk');
    await press(app, '\r', '1 unsaved change');
    config.edit('support', { name: 'Helpdesk' });
    await press(app, keys.ctrlS, 'Review changes');
    await press(app, 'y', 'Not saved: name changed on the Platform since you loaded it');
    config.edit('support', { name: 'Service desk' });
    await press(app, keys.ctrlR, 'Service desk · configuration · 1 unsaved change');
    // r now reloads; it doesn't put back the older values the refused save saw.
    await press(app, 'r', 'Reloaded the stored configuration.');
    expect(frame(app)).toContain('Service desk · configuration · 1 unsaved change');
    expect(frame(app)).not.toContain('Helpdesk');
  });

  it('keeps instructions read-only when the Platform returns only their resolution', async () => {
    const { app, config } = await openConfig('Publisher');
    await field(app, 'Instructions');
    await press(app, '\r', 'Esc done (kept in the draft, not saved)');
    app.stdin.write(' Extra.');
    await press(app, keys.escape, '1 unsaved change');
    config.edit('publisher', { resolvedOnly: true });
    await press(app, 'r', 'Instructions are read-only now: the Platform returned only their resolution');
    expect(frame(app)).toContain('· read-only');
    await press(app, keys.ctrlS, 'Review changes');
    await press(app, 'y', /Not saved: .*stored instructions were not returned/);
    expect(config.patches()).toEqual([]);

    await press(app, 'u', 'Reverted instructions');
    await press(app, '\r', 'The Platform returned only the resolved instructions, so they are read-only here.');
    await field(app, 'Code mode');
    await press(app, ' ', '1 unsaved change');
    await press(app, keys.ctrlS, 'Review changes');
    await press(app, 'y', 'Saved code mode');
    expect(config.patches()).toEqual([{ agentId: 'publisher', body: { codeMode: true } }]);
  });

  it('says block instructions became read-only rather than that they changed', async () => {
    const { app, config } = await openConfig('Support');
    await field(app, 'Instructions');
    await press(app, '\r', /Enter edit/);
    await press(app, ']', '1 unsaved change');
    await press(app, keys.escape, 'Ctrl+S review & save');
    config.edit('support', { resolvedOnly: true });
    await press(app, 'r', 'Instructions are read-only now: the Platform returned only their resolution');
    expect(frame(app)).not.toContain('changed on the Platform while you were editing');
  });

  it('says which drafted fields changed on the Platform when a reload replaces the values the draft is checked against', async () => {
    const { app, config } = await openConfig('Support');
    await press(app, '\r', 'Enter done · Esc cancel');
    app.stdin.write(' Desk');
    await press(app, '\r', '1 unsaved change');
    config.edit('support', { name: 'Helpdesk' });
    await press(app, 'r', 'name changed on the Platform while you were editing; your draft is kept');
    expect(frame(app)).toContain('Helpdesk · configuration · 1 unsaved change');

    // A reload that moves nothing under the draft says only that it reloaded.
    config.edit('support', { description: 'Changed elsewhere' });
    await press(app, 'r', 'Reloaded the stored configuration.');
    expect(config.patches()).toEqual([]);
  });

  it('sends one write however often the save is confirmed while it runs', async () => {
    const { app, config } = await openConfig('Publisher');
    await field(app, 'Code mode');
    await press(app, ' ', '1 unsaved change');
    const resume = config.holdPatches();
    await press(app, keys.ctrlS, 'Review changes');
    await press(app, 'y', 'Saving…');
    for (const key of ['y', '\r', keys.ctrlS, 'y']) app.stdin.write(key);
    await new Promise(resolve => setTimeout(resolve, 50));
    resume();
    await press(app, 'Saved code mode', 'Saved code mode');
    expect(config.patches()).toHaveLength(1);
  });

  it('keeps the read-back of a save when a refresh asked during the save answers after it', async () => {
    const { app, config } = await openConfig('Publisher');
    await field(app, 'Code mode');
    // The summary under the selected field: what the screen holds as stored.
    const codeMode = () => {
      const lines = frame(app).split('\n');
      return lines[lines.findIndex(line => line.includes('▸  Code mode')) + 1]?.split('│')[1]?.trim();
    };
    const before = codeMode();
    await press(app, ' ', '1 unsaved change');
    const resumePatch = config.holdPatches();
    await press(app, keys.ctrlS, 'Review changes');
    await press(app, 'y', 'Saving…');
    await vi.waitFor(() => expect(config.patches()).toHaveLength(1));
    // A refresh during the save reads the agent before the write lands, and answers last.
    const read = config.holdReads();
    app.stdin.write(keys.ctrlR);
    await read.held;
    await new Promise(resolve => setTimeout(resolve, 100));
    read.stop();
    resumePatch();
    await press(app, 'Saved code mode', 'Saved code mode');
    const saved = codeMode();
    expect(saved).not.toBe(before);
    read.release();
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(codeMode()).toBe(saved);
    expect(frame(app)).not.toContain('unsaved change');
    expect(config.patches()).toHaveLength(1);
  });

  it('does the refresh asked for during a save once the save fails', async () => {
    const { app, config } = await openConfig('Publisher');
    await field(app, 'Code mode');
    await press(app, ' ', '1 unsaved change');
    config.failNextPatch(500);
    const resumePatch = config.holdPatches();
    await press(app, keys.ctrlS, 'Review changes');
    await press(app, 'y', 'Saving…');
    await vi.waitFor(() => expect(config.patches()).toHaveLength(1));
    config.edit('publisher', { name: 'Publisher two' });
    app.stdin.write(keys.ctrlR);
    await new Promise(resolve => setTimeout(resolve, 50));
    resumePatch();
    await see(app, () => expect(frame(app)).toContain('Publisher two · configuration · 1 unsaved change'));
    expect(frame(app)).toContain('Not saved');
  });

  it('reports a rejected save without clearing the draft', async () => {
    const { app, config, sdk } = await openConfig('Publisher');
    await field(app, 'Code mode');
    await press(app, ' ', '1 unsaved change');
    config.failNextPatch(403);
    await press(app, keys.ctrlS, 'Review changes');
    await press(app, 'y', /Not saved: .*/);
    expect(frame(app)).toContain('1 unsaved change');
    expect((await read(sdk, 'publisher')).codeMode).toBe(false);
    expect(frame(app)).not.toContain('missing or expired');

    // A refused credential says how to sign in again rather than looking like a permission refusal.
    config.failNextPatch(401);
    await press(app, keys.ctrlS, 'Review changes');
    // The server's own words now lead, so the advice can wrap; it is matched across the wrap.
    await press(
      app,
      'y',
      /Update failed \(401\) · The Platform session is missing[\s\S]*Ctrl\+K › Sign in[\s\S]*starts a new one\./,
    );
    expect(frame(app)).toContain('1 unsaved change');
  });

  it('keeps an unsaved draft while returning to the chat, and guards leaving the agent', async () => {
    const { app } = await openConfig('Publisher');
    await field(app, 'Code mode');
    await press(app, ' ', '1 unsaved change');
    await press(app, keys.escape, '/help');
    await press(app, '/config\r', 'Publisher · configuration · 1 unsaved change');
    await press(app, keys.escape, '/help');
    await press(app, '\x01', /unsaved configuration for Publisher in Local project will be discarded/);
  });
});

describe('Configuration from the chat', () => {
  it('refuses to flatten structured instructions, and renames through the checked save', async () => {
    const { app, config, sdk } = await openConfig('Support');
    await press(app, keys.escape, '/help');
    await press(app, '/instructions Just be nice\r', 'Not changed: instructions are blocks; use /config.');
    expect(config.patches()).toEqual([]);
    // A refused command stays in the composer.
    app.stdin.write('\x7f'.repeat(30));

    await press(app, '/rename Support Desk\r', 'Agent renamed.');
    expect(config.patches()).toEqual([{ agentId: 'support', body: { name: 'Support Desk' } }]);
    expect((await read(sdk, 'support')).name).toBe('Support Desk');
    await press(app, '/rename Support Desk\r', 'Already set; nothing saved.');
    expect(config.patches()).toHaveLength(1);
  });
});
