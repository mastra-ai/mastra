import type { PlatformAgentDeployPick, PlatformInstructionBlock, UpdatePlatformAgentInput } from '@mastra/platform';
import type { PlatformAgent } from '@mastra/surface-engine/platform';

import type { ChatView } from '../chat';

type Record = Awaited<ReturnType<PlatformAgent['record']>>;
type ConnectionSettings = NonNullable<UpdatePlatformAgentInput['connectionToolSettings']>;
type McpPick = NonNullable<UpdatePlatformAgentInput['mcpServers']>[number];

/** Multi-select over `items`; returns the new selection, or undefined on esc or when nothing changed. */
async function toggleList<T>(
  chat: ChatView,
  title: string,
  items: { key: string; label: string; description?: string; value: T }[],
  selected: Set<string>,
): Promise<Set<string> | undefined> {
  const next = await chat.pickMany(title, items, selected);
  if (!next || (next.size === selected.size && [...next].every(k => selected.has(k)))) return undefined;
  return next;
}

// Each editor resolves true only when it saved a change, so cancelling never reports "Saved".

export async function editBuiltinTools(
  agent: PlatformAgent,
  record: Record,
  chat: ChatView,
): Promise<boolean | string> {
  const groups = await agent.listBuiltinTools();
  const current = new Set((record.builtinTools as string[] | undefined) ?? []);
  const items = groups.flatMap(g =>
    g.tools.map(t => ({ key: t.id, label: t.name, description: `${g.name} · ${t.description}`, value: t.id })),
  );
  if (!items.length) return 'The Platform offers no built-in tools';
  const next = await toggleList(chat, 'Built-in tools', items, current);
  if (!next) return false;
  await agent.update({ builtinTools: [...next] });
  return true;
}

/** Per-connection tool allowlists and approval rules for the connections the agent already uses. */
export async function editConnectionLimits(
  agent: PlatformAgent,
  record: Record,
  chat: ChatView,
): Promise<boolean | string> {
  const ids = (record.connectionIds as string[] | undefined) ?? [];
  if (!ids.length) return 'This agent has no connections yet; add them in the Platform web app';
  const settings: ConnectionSettings = { ...(record.connectionToolSettings as ConnectionSettings | undefined) };
  const connectionId = await chat.pick(
    'Connection',
    ids.map(id => ({ label: id, value: id })),
  );
  if (!connectionId) return false;
  const tools = await agent.listConnectionTools(connectionId);
  const entry = { ...settings[connectionId] };
  const mode = await chat.pick('What to change', [
    {
      label: 'Allowed tools',
      description: entry.allowTools ? `${entry.allowTools.length} allowed` : 'all',
      value: 'allow',
    },
    {
      label: 'Tools that need approval',
      description:
        entry.requireApproval === true
          ? 'all'
          : Array.isArray(entry.requireApproval)
            ? `${entry.requireApproval.length}`
            : 'none',
      value: 'approval',
    },
  ] as const);
  if (!mode) return false;
  const items = tools.map(t => ({ key: t.name, label: t.name, description: t.description, value: t.name }));
  if (mode === 'allow') {
    const next = await toggleList(chat, 'Allowed tools (none selected = all)', items, new Set(entry.allowTools ?? []));
    if (!next) return false;
    entry.allowTools = next.size ? [...next] : undefined;
  } else {
    const start = entry.requireApproval === true ? tools.map(t => t.name) : entry.requireApproval || [];
    const next = await toggleList(chat, 'Tools that need approval', items, new Set(start));
    if (!next) return false;
    entry.requireApproval = next.size === tools.length && tools.length ? true : next.size ? [...next] : false;
  }
  settings[connectionId] = entry;
  await agent.update({ connectionToolSettings: settings });
  return true;
}

export async function editMcpServers(agent: PlatformAgent, record: Record, chat: ChatView): Promise<boolean | string> {
  const servers = await agent.listMcpServers();
  if (!servers.length) return "The project's Mastra servers don't serve any MCP servers";
  const current = (record.mcpServers as McpPick[] | undefined) ?? [];
  const key = (s: { environmentId?: string; serverId: string }) => `${s.environmentId ?? ''}:${s.serverId}`;
  const next = await toggleList(
    chat,
    'MCP servers',
    servers.map(s => ({ key: key(s), label: s.name, description: `${s.environmentName} · ${s.url}`, value: s })),
    new Set(current.map(key)),
  );
  if (!next) return false;
  // Keep servers added elsewhere (e.g. with headers) that the project list doesn't include.
  const listed = new Set(servers.map(key));
  await agent.update({
    mcpServers: [
      ...current.filter(s => !listed.has(key(s))),
      ...servers
        .filter(s => next.has(key(s)))
        .map(
          s =>
            current.find(c => key(c) === key(s)) ?? {
              serverId: s.serverId,
              name: s.name,
              url: s.url,
              environmentId: s.environmentId,
            },
        ),
    ],
  });
  return true;
}

export async function editDeploys(agent: PlatformAgent, record: Record, chat: ChatView): Promise<boolean | string> {
  const deploys = await agent.listDeploys();
  if (!deploys.length) return 'The project has no running Mastra servers';
  const picks = new Map(
    ((record.deploys as PlatformAgentDeployPick[] | undefined) ?? []).map(d => [d.environmentId, d]),
  );
  const items = deploys.flatMap(d => [
    ...(d.processors ?? []).map(p => ({
      key: `p:${d.environmentId}:${p.id}`,
      label: `Processor ${p.name ?? p.id}`,
      description: `${d.environmentName} · ${p.phases.join('/')}`,
      value: { env: d.environmentId, processor: p },
    })),
    ...(d.scorers ?? []).map(s => ({
      key: `s:${d.environmentId}:${s.id}`,
      label: `Scorer ${s.name ?? s.id}`,
      description: d.environmentName,
      value: { env: d.environmentId, scorer: s },
    })),
  ]);
  if (!items.length) return "The project's Mastra servers report no processors or scorers";
  const selected = new Set<string>();
  for (const [env, pick] of picks) {
    pick.processors?.forEach(p => selected.add(`p:${env}:${p.processorId}`));
    pick.scorers?.forEach(s => selected.add(`s:${env}:${s.scorerId}`));
  }
  const next = await toggleList<unknown>(chat, 'Processors and scorers', items, selected);
  if (!next) return false;
  const result = new Map<string, PlatformAgentDeployPick>();
  for (const item of items) {
    if (!next.has(item.key)) continue;
    const pick = result.get(item.value.env) ?? { environmentId: item.value.env, processors: [], scorers: [] };
    const previous = picks.get(item.value.env);
    if ('processor' in item.value && item.value.processor) {
      const id = item.value.processor.id;
      const phases =
        previous?.processors?.find(p => p.processorId === id)?.phases ??
        (item.value.processor.phases.filter(p => p === 'input' || p === 'output') as ('input' | 'output')[]);
      pick.processors!.push({ processorId: id, phases });
    } else if ('scorer' in item.value && item.value.scorer) {
      const id = item.value.scorer.id;
      pick.scorers!.push(previous?.scorers?.find(s => s.scorerId === id) ?? { scorerId: id });
    }
    result.set(item.value.env, pick);
  }
  await agent.update({ deploys: [...result.values()] });
  return true;
}

export async function editSkills(agent: PlatformAgent, record: Record, chat: ChatView): Promise<boolean | string> {
  const skills = await agent.listStoredSkills();
  const current = new Set((record.skillIds as string[] | undefined) ?? []);
  const choice = await chat.pick('Skills', [
    { label: 'Choose skills for this agent', value: 'attach' },
    { label: '+ Write a new skill', value: 'new' },
    ...(skills.length ? [{ label: 'Delete a skill from the project', value: 'delete' }] : []),
  ]);
  if (choice === 'attach') {
    if (!skills.length) return 'The project has no skills yet';
    const next = await toggleList(
      chat,
      'Skills',
      skills.map(s => ({ key: s.id, label: s.name, description: s.description ?? undefined, value: s.id })),
      current,
    );
    if (!next) return false;
    await agent.update({ skillIds: [...next] });
    return true;
  } else if (choice === 'new') {
    const name = await chat.ask('Skill name');
    if (!name?.trim()) return false;
    const description = (await chat.ask('What is it for?')) ?? '';
    const instructions = await chat.ask('Instructions');
    if (!instructions?.trim()) return false;
    const skill = await agent.saveStoredSkill({ name: name.trim(), description, instructions });
    await agent.update({ skillIds: [...current, skill.id] });
    return true;
  } else if (choice === 'delete') {
    const id = await chat.pick(
      'Delete which skill?',
      skills.map(s => ({
        label: s.name,
        description: current.has(s.id) ? 'used by this agent' : undefined,
        value: s.id,
      })),
    );
    if (!id) return false;
    await agent.deleteStoredSkill(id);
    return true;
  }
  return false;
}

/** Instructions as blocks: edit, add, or remove text blocks; saved prompt blocks are kept as they are. */
export async function editInstructionBlocks(
  agent: PlatformAgent,
  record: Record,
  chat: ChatView,
): Promise<boolean | string> {
  const raw = record.instructions;
  const blocks: PlatformInstructionBlock[] = Array.isArray(raw)
    ? [...(raw as PlatformInstructionBlock[])]
    : typeof raw === 'string' && raw
      ? [{ type: 'text', content: raw }]
      : [];
  const original = JSON.stringify(blocks);
  const clip = (s: string) => (s.length > 60 ? `${s.slice(0, 60).replace(/\s+/g, ' ')}…` : s.replace(/\s+/g, ' '));
  for (;;) {
    const picked = await chat.pick('Instruction blocks', [
      ...blocks.map((b, i) => ({
        label: `${i + 1}. ${b.type === 'prompt_block_ref' ? `saved prompt ${b.id}` : clip(b.content)}`,
        description: b.type === 'text' ? 'enter to edit' : 'saved prompt block',
        value: String(i),
      })),
      { label: '+ Add a text block', value: 'add' },
      ...(blocks.length > 1 ? [{ label: '× Remove a block', value: 'remove' }] : []),
    ]);
    if (!picked) break;
    if (picked === 'add') {
      const content = await chat.ask('Block text');
      if (content?.trim()) blocks.push({ type: 'text', content: content.trim() });
    } else if (picked === 'remove') {
      const index = await chat.pick(
        'Remove which block?',
        blocks.map((b, i) => ({
          label: `${i + 1}. ${b.type === 'prompt_block_ref' ? b.id : clip(b.content)}`,
          value: String(i),
        })),
      );
      if (index) blocks.splice(Number(index), 1);
    } else {
      const block = blocks[Number(picked)]!;
      if (block.type !== 'text') continue;
      const content = await chat.ask('Block text', block.content);
      if (content?.trim()) blocks[Number(picked)] = { type: 'text', content: content.trim() };
    }
  }
  if (!blocks.length || JSON.stringify(blocks) === original) return false;
  await agent.update({ instructions: blocks.length === 1 && blocks[0]!.type === 'text' ? blocks[0]!.content : blocks });
  return true;
}
