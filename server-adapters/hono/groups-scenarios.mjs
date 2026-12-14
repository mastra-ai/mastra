// Live scenarios for group conversations against real models.
// Start `node groups-demo.mjs` first, then run `node groups-scenarios.mjs`.
// Set GROUPS_DEMO_URL to target another server.
const base = `${process.env.GROUPS_DEMO_URL ?? 'http://localhost:4111'}/api/groups/launchTeam/conversations`;
const j = (r) => r.json();
const post = (u, b) => fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));
const create = async (title) => (await post(base, { title })).body;
const send = async (id, content) => post(`${base}/${id}/messages`, { content });
const details = (id) => fetch(`${base}/${id}`).then(j);
const tasks = (id) => fetch(`${base}/${id}/tasks`).then(j);
const short = (m) => `${m.sender}${m.taskId ? ' [task]' : ''}${m.source?.threadId ? ' [from thread]' : ''}: ${m.content.replace(/\s+/g, ' ').slice(0, 110)}`;
const results = [];
async function scenario(name, fn) {
  const t = Date.now();
  try { const r = await fn(); results.push([name, r.ok ? 'PASS' : 'FAIL', r.note]); console.log(`\n## ${name} — ${r.ok ? 'PASS' : 'FAIL'} (${((Date.now()-t)/1000).toFixed(1)}s)\n${r.log}`); }
  catch (e) { results.push([name, 'ERROR', e.message]); console.log(`\n## ${name} — ERROR ${e.message}`); }
}
const after = async (id, n) => (await details(id)).messages.slice(n);

await scenario('1 mention reply', async () => {
  const c = await create('S1 mention');
  const r = await send(c.id, '@scout in one sentence, who are Relay\'s closest competitors for offline debugging?');
  const msgs = await after(c.id, 0);
  return { ok: r.status === 200 && msgs.some(m => m.sender === 'scout'), log: msgs.map(short).join('\n') };
});
await scenario('2 unaddressed fallback', async () => {
  const c = await create('S2 fallback');
  await send(c.id, 'What should we call the launch blog post?');
  const msgs = await after(c.id, 1);
  return { ok: msgs.some(m => ['writer','scout'].includes(m.sender)), log: msgs.map(short).join('\n') };
});
await scenario('3 @everyone', async () => {
  const c = await create('S3 everyone');
  await send(c.id, '@everyone one word each: how do you feel about a Tuesday launch?');
  const senders = new Set((await after(c.id, 1)).map(m => m.sender));
  const msgs = await after(c.id, 1);
  return { ok: senders.has('writer') && senders.has('scout'), log: msgs.map(short).join('\n') };
});
await scenario('4 tool handoff', async () => {
  const c = await create('S4 handoff');
  await send(c.id, '@writer draft a one-line Relay tagline, then hand off to scout to fact-check it against what Relay does (offline-only debugging).');
  const msgs = await after(c.id, 1);
  const w = msgs.findIndex(m => m.sender === 'writer'), s = msgs.findIndex(m => m.sender === 'scout');
  return { ok: w >= 0 && s > w, log: msgs.map(short).join('\n') };
});
await scenario('5 assigned task in side thread', async () => {
  const c = await create('S5 task');
  await send(c.id, '@writer create a team task assigned to @scout: "List 3 competitors for offline debugging". Do not do it yourself.');
  const ts = await tasks(c.id);
  const msgs = await after(c.id, 1);
  const t = ts.find(t => t.assignee === 'scout');
  const card = msgs.find(m => m.taskId === t?.id && m.sender === 'scout');
  const thread = t?.threadId ? (await details(t.threadId)).messages.map(short).join('\n    ') : '(none)';
  return { ok: !!t && t.status === 'completed' && !!t.threadId && !!card, log: `${msgs.map(short).join('\n')}\n  tasks: ${JSON.stringify(ts.map(({id,assignee,createdBy,status,threadId})=>({id,assignee,createdBy,status,threadId:!!threadId})))}\n  thread:\n    ${thread}` };
});
await scenario('6 reviewer contradiction → thread → resolve', async () => {
  const c = await create('S6 review');
  await send(c.id, 'Decision: Relay is offline-only. It never syncs to the cloud.');
  const before = (await details(c.id)).messages.length;
  await send(c.id, '@writer write a tagline about Relay\'s real-time cloud sync across teams');
  const d = await details(c.id);
  const msgs = d.messages.slice(before);
  const threads = d.threads ?? [];
  const reviewerActed = msgs.some(m => m.sender === 'reviewer' || m.source?.threadId);
  return { ok: reviewerActed || msgs.some(m => /offline|conflict|decision/i.test(m.content)), note: reviewerActed ? 'reviewer intervened' : 'writer self-corrected', log: msgs.map(short).join('\n') + `\n  threads: ${JSON.stringify(threads).slice(0,300)}` };
});
await scenario('7 ask_human pause + answer', async () => {
  const c = await create('S7 human');
  await send(c.id, '@writer write the pricing line for the Relay launch page. You do not know the price; ask a human rather than guessing.');
  const d1 = await details(c.id);
  const waiting = d1.waiting;
  const n = d1.messages.length;
  if (!waiting) return { ok: false, log: d1.messages.map(short).join('\n') + '\n  (not waiting)' };
  await send(c.id, '$12 per seat per month');
  const d2 = await details(c.id);
  const msgs = d2.messages.slice(n - 1);
  return { ok: !d2.waiting && msgs.some(m => m.sender === 'writer' && /12/.test(m.content)), log: `waiting: ${JSON.stringify(waiting)}\n` + msgs.map(short).join('\n') };
});
await scenario('8 no ping-pong', async () => {
  const c = await create('S8 loop');
  await send(c.id, '@writer and @scout, keep debating whether to launch Tuesday or Wednesday, mention each other every reply.');
  const msgs = await after(c.id, 1);
  const counts = msgs.reduce((a, m) => (a[m.sender] = (a[m.sender] ?? 0) + 1, a), {});
  return { ok: msgs.length <= 6, note: JSON.stringify(counts), log: msgs.map(short).join('\n') };
});
console.log('\n# Summary'); for (const r of results) console.log(r.join(' | '));
process.exitCode = results.every(r => r[1] === 'PASS') ? 0 : 1;
