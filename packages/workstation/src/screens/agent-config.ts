import { isKnownInstructionBlock, MastraPlatformError, PlatformAgentConfigConflictError } from '@mastra/platform';
import type {
  MastraProject,
  PlatformAgent,
  PlatformAgentConfigChanges,
  PlatformAgentModelChoice,
  PlatformAgentStoredConfig,
  PlatformBuiltinToolGroup,
  PlatformInstructionBlock,
  PlatformSkillChoice,
  PlatformStoredInstructions,
  PlatformUnknownInstructionBlock,
} from '@mastra/platform';
import { errorState, stateView, wrap } from '../components/chrome.js';
import type { ViewState } from '../components/chrome.js';
import { isKey } from '../components/keys.js';
import { Screen } from '../components/screen.js';
import type { Env } from '../components/screen.js';
import { block, columns, fitLine, paint, rule } from '../components/style.js';
import { TextArea } from '../components/text-area.js';
import { TextField } from '../components/text-field.js';
import { describeError, safeText } from '../conversation.js';

type Field = keyof PlatformAgentConfigChanges;
type Block = PlatformInstructionBlock | PlatformUnknownInstructionBlock;
type Choice = { id: string; label: string; note?: string; locked?: boolean };

const FIELDS: { id: Field; label: string }[] = [
  { id: 'name', label: 'Name' },
  { id: 'description', label: 'Description' },
  { id: 'instructions', label: 'Instructions' },
  { id: 'model', label: 'Model' },
  { id: 'connectionIds', label: 'Connections' },
  { id: 'skillIds', label: 'Skills' },
  { id: 'builtinTools', label: 'Built-in tools' },
  { id: 'codeMode', label: 'Code mode' },
];

const SKILLS_PER_PAGE = 50;
const RACE_NOTE =
  'Saving first checks that these fields have not changed on the Platform since they were loaded. The Platform has no conditional write, so an edit landing during the save itself can still be overwritten.';

type Mode =
  | { kind: 'fields' }
  | { kind: 'text'; field: 'description' | 'instructions'; area: TextArea }
  | { kind: 'line'; field: TextField }
  | { kind: 'blocks' }
  | { kind: 'block-text'; index: number; area: TextArea }
  | { kind: 'block-ref'; index: number; field: TextField }
  | { kind: 'pick'; field: 'model' | 'connectionIds' | 'skillIds' | 'builtinTools' }
  | { kind: 'review' }
  | { kind: 'saving' };

interface Catalog<T> {
  items?: T;
  state?: ViewState;
}

/** The stored value of a field, as the update compares it. */
function storedValue(config: PlatformAgentStoredConfig, field: Field): unknown {
  if (field === 'skillIds') return config.skills.map(skill => skill.id);
  return config[field];
}

/** JSON with object keys sorted, so equal values compare equal whatever order the Platform sends keys in. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);

function blockKind(block: Block): string {
  if (!isKnownInstructionBlock(block)) return `${safeText(block.type)} (kept as stored)`;
  if (block.type === 'prompt_block_ref') return 'prompt block reference';
  if (block.type === 'prompt_block') return 'inline prompt block';
  return 'text';
}

function blockSummary(block: Block): string {
  if (!isKnownInstructionBlock(block))
    return 'This workspace does not know this block kind; it is saved back unchanged.';
  const rules = 'rules' in block && block.rules ? ' · rules kept as stored' : '';
  if (block.type === 'prompt_block_ref') return `→ ${safeText(block.id)}${rules}`;
  return `${safeText(block.content.split('\n')[0] ?? '')}${rules}`;
}

/**
 * A managed agent's stored configuration, edited as a draft. Nothing is written until the draft is
 * reviewed and the save confirmed with `y`; the save sends only the changed fields, checks them
 * against the values loaded, then shows the configuration read back from the Platform.
 */
export class AgentConfig extends Screen {
  #config?: PlatformAgentStoredConfig;
  #state: ViewState = { kind: 'loading', message: 'Loading the stored configuration…' };
  #draft: PlatformAgentConfigChanges = {};
  #mode: Mode = { kind: 'fields' };
  #cursor = 0;
  #pick = 0;
  #blockCursor = 0;
  #scroll = 0;
  #notice = '';
  #warning = '';
  #conflict?: PlatformAgentStoredConfig;
  #reloads = 0;
  #saves = 0;
  /** A refresh asked for while a save ran; its read was dropped, so a save that fails reloads instead. */
  #refreshDuringSave = false;
  #models: Catalog<PlatformAgentModelChoice[]> = {};
  #tools: Catalog<PlatformBuiltinToolGroup[]> = {};
  #connections: Catalog<{ id: string; integrationId: string; status: string; label?: string }[]> = {};
  #skills: Catalog<PlatformSkillChoice[]> & { page: number; hasMore: boolean; total: number } = {
    page: 0,
    hasMore: false,
    total: 0,
  };

  constructor(
    env: Env,
    private readonly project: MastraProject,
    private readonly agent: PlatformAgent,
    private readonly handlers: { onSaved: () => void },
  ) {
    super(env);
    this.changed();
  }

  get dirty(): boolean {
    const editing = ['text', 'line', 'block-text', 'block-ref'].includes(this.#mode.kind);
    return editing || Object.keys(this.#draft).length > 0;
  }

  protected override effects(): void {
    this.env.dirty.set(
      `config:${this.agent.id}`,
      this.dirty ? `unsaved configuration for ${safeText(this.agent.name)}` : undefined,
    );
    this.effect('config', [this.refreshes, this.#reloads], () => {
      const controller = new AbortController();
      // A save reads the configuration back; a read started before it must not replace that.
      const saves = this.#saves;
      const startedSaving = this.#mode.kind === 'saving';
      if (startedSaving) this.#refreshDuringSave = true;
      const outdated = () =>
        controller.signal.aborted || startedSaving || this.#saves !== saves || this.#mode.kind === 'saving';
      void this.agent.configuration
        .read({ signal: controller.signal })
        .then(config => {
          if (outdated()) return;
          const previous = this.#config;
          const moved = previous
            ? (Object.keys(this.#draft) as Field[]).filter(
                field => !same(storedValue(previous, field), storedValue(config, field)),
              )
            : [];
          this.#config = config;
          // These values are newer than any snapshot a refused save kept.
          this.#conflict = undefined;
          this.#state = { kind: 'empty', message: '' };
          this.#prune();
          // The draft is now checked against these values, so say which drafted fields moved under it.
          const kept = moved.filter(field => field in this.#draft);
          // Instructions that became read-only can't be saved at all, which matters more than having moved.
          if (config.instructionsReadOnly && 'instructions' in this.#draft)
            this.#notice =
              'Instructions are read-only now: the Platform returned only their resolution. u reverts them.';
          else if (kept.length)
            this.#notice = `${kept.map(label).join(', ')} changed on the Platform while you were editing; your draft is kept. Review it before saving.`;
          else if (this.#notice === RELOADING) this.#notice = 'Reloaded the stored configuration.';
          this.changed();
        })
        .catch(error => {
          if (outdated()) return;
          if (this.#config) this.#notice = `Stale: reloading failed · ${describeError(error)}`;
          else this.#state = errorState(error);
          this.changed();
        });
      return () => controller.abort();
    });
    this.effect('catalogs', [this.refreshes], () => {
      const controller = new AbortController();
      const { signal } = controller;
      const load = <T>(target: Catalog<T>, read: () => Promise<T>) => {
        target.state = { kind: 'loading', message: 'Loading choices…' };
        void read()
          .then(items => {
            if (signal.aborted) return;
            target.items = items;
            target.state = undefined;
            this.changed();
          })
          .catch(error => {
            if (signal.aborted) return;
            target.state = errorState(error);
            this.changed();
          });
      };
      load(this.#models, () => this.agent.configuration.listModels({ signal }));
      load(this.#tools, () => this.agent.configuration.listBuiltinTools({ signal }));
      load(this.#connections, async () =>
        (await this.project.connect.listConnections())
          .filter(row => !row.resourceId)
          .map(row => ({
            id: row.id,
            integrationId: row.integrationId,
            status: row.status,
            ...(row.accountLabel && { label: row.accountLabel }),
          })),
      );
      return () => controller.abort();
    });
    this.effect('skills', [this.refreshes, this.#skills.page], () => {
      const controller = new AbortController();
      const skills = this.#skills;
      skills.state = { kind: 'loading', message: 'Loading skills…' };
      void this.agent.configuration
        .listSkills({ page: skills.page, perPage: SKILLS_PER_PAGE, signal: controller.signal })
        .then(result => {
          if (controller.signal.aborted) return;
          skills.items = result.skills;
          skills.hasMore = result.hasMore;
          skills.total = result.total;
          skills.state = undefined;
          this.changed();
        })
        .catch(error => {
          if (controller.signal.aborted) return;
          skills.state = errorState(error);
          this.changed();
        });
      return () => controller.abort();
    });
  }

  /** Drops draft fields that now equal what is stored. */
  #prune() {
    const config = this.#config;
    if (!config) return;
    for (const field of Object.keys(this.#draft) as Field[])
      if (same(this.#draft[field], storedValue(config, field))) delete this.#draft[field];
  }

  #value<F extends Field>(field: F): PlatformAgentConfigChanges[F] {
    if (field in this.#draft) return this.#draft[field];
    return storedValue(this.#config!, field) as PlatformAgentConfigChanges[F];
  }

  #set<F extends Field>(field: F, value: PlatformAgentConfigChanges[F]) {
    this.#draft = { ...this.#draft, [field]: value };
    this.#prune();
    this.#notice = '';
  }

  /** The built-in tools in effect: the stored choice, or the Platform's defaults the agent has now. */
  #builtinTools(): string[] {
    const chosen = this.#value('builtinTools');
    if (chosen) return chosen;
    const offered = new Set(this.#tools.items?.flatMap(group => group.tools.map(tool => tool.id)) ?? []);
    return this.#config!.tools.filter(tool => offered.has(tool));
  }

  #choices(field: 'model' | 'connectionIds' | 'skillIds' | 'builtinTools'): { choices: Choice[]; state?: ViewState } {
    const config = this.#config!;
    if (field === 'model') {
      const models = this.#models.items ?? [];
      const current = this.#value('model');
      const choices: Choice[] = models.map(model => ({
        id: model.id,
        label: safeText(model.id),
        ...(model.releaseDate && { note: model.releaseDate }),
      }));
      if (current && !models.some(model => model.id === current))
        choices.unshift({ id: current, label: safeText(current), note: 'not offered now' });
      return { choices, state: this.#models.state };
    }
    if (field === 'connectionIds') {
      const usable = (this.#connections.items ?? []).filter(
        row => row.status === 'active' || row.status === 'needs_reauth',
      );
      const attached = this.#value('connectionIds') ?? [];
      const choices: Choice[] = [
        ...[...new Set([...config.connectionIds, ...attached])]
          .filter(id => !usable.some(row => row.id === id))
          .map(id => ({ id, label: safeText(id), note: 'unavailable: inactive or removed', locked: true })),
        ...usable.map(row => ({
          id: row.id,
          label: `${safeText(row.integrationId)} · ${safeText(row.label ?? row.id)}`,
          ...(row.status === 'needs_reauth' && { note: 'needs reauthorization' }),
        })),
      ];
      return { choices, state: this.#connections.state };
    }
    if (field === 'skillIds') {
      const catalog = this.#skills.items ?? [];
      const known = new Set(catalog.map(skill => skill.id));
      const choices: Choice[] = [
        ...config.skills
          .filter(skill => skill.label === skill.id && !known.has(skill.id))
          .map(skill => ({
            id: skill.id,
            label: safeText(skill.id),
            note: 'gone: no longer a stored skill',
            locked: true,
          })),
        ...catalog.map(skill => ({
          id: skill.id,
          label: safeText(skill.name),
          ...(skill.description && { note: safeText(skill.description) }),
        })),
      ];
      return { choices, state: this.#skills.state };
    }
    const choices: Choice[] = (this.#tools.items ?? []).flatMap(group =>
      group.tools.map(tool => ({
        id: tool.id,
        label: `${safeText(group.name)} · ${safeText(tool.name)}`,
        ...(tool.description && { note: safeText(tool.description) }),
      })),
    );
    return { choices, state: this.#tools.state };
  }

  #chosen(field: 'model' | 'connectionIds' | 'skillIds' | 'builtinTools'): string[] {
    if (field === 'model') return [this.#value('model') ?? ''];
    if (field === 'builtinTools') return this.#builtinTools();
    return this.#value(field) ?? [];
  }

  // ── keys ──────────────────────────────────────────────────────────────────────────────────────

  handleKey(data: string): boolean {
    if (!this.#config) return false;
    const mode = this.#mode;
    switch (mode.kind) {
      case 'saving':
        return true;
      case 'review':
        if (data === 'y') void this.#save();
        else if (data === 'n' || isKey(data, 'escape')) this.#mode = { kind: 'fields' };
        else return true;
        this.changed();
        return true;
      case 'text': {
        if (isKey(data, 'escape')) {
          const value = mode.area.value;
          this.#set(mode.field, value);
          this.#mode = { kind: 'fields' };
          this.changed();
          return true;
        }
        const consumed = mode.area.handleKey(data);
        this.env.invalidate();
        return consumed;
      }
      case 'line': {
        if (isKey(data, 'escape')) return (this.#close(), true);
        const consumed = mode.field.handleKey(data);
        this.env.invalidate();
        return consumed;
      }
      case 'block-text': {
        if (isKey(data, 'escape')) {
          const blocks = [...(this.#value('instructions') as Block[])];
          blocks[mode.index] = { ...blocks[mode.index]!, content: mode.area.value } as Block;
          this.#set('instructions', blocks);
          this.#mode = { kind: 'blocks' };
          this.changed();
          return true;
        }
        const consumed = mode.area.handleKey(data);
        this.env.invalidate();
        return consumed;
      }
      case 'block-ref': {
        if (isKey(data, 'escape')) {
          this.#mode = { kind: 'blocks' };
          this.changed();
          return true;
        }
        const consumed = mode.field.handleKey(data);
        this.env.invalidate();
        return consumed;
      }
      case 'blocks':
        return this.#blocksKey(data);
      case 'pick':
        return this.#pickKey(mode.field, data);
      case 'fields':
        return this.#fieldsKey(data);
    }
  }

  #close() {
    this.#mode = { kind: 'fields' };
    this.changed();
  }

  #fieldsKey(data: string): boolean {
    const field = FIELDS[this.#cursor]!.id;
    if (isKey(data, 'up')) this.#cursor = Math.max(0, this.#cursor - 1);
    else if (isKey(data, 'down')) this.#cursor = Math.min(FIELDS.length - 1, this.#cursor + 1);
    else if (isKey(data, 'pageDown')) this.#scroll += 10;
    else if (isKey(data, 'pageUp')) this.#scroll = Math.max(0, this.#scroll - 10);
    else if (isKey(data, 'enter') || data === ' ') this.#edit(field);
    else if (data === 'u') {
      if (field in this.#draft) {
        const { [field]: _dropped, ...rest } = this.#draft;
        this.#draft = rest;
        this.#notice = `Reverted ${FIELDS[this.#cursor]!.label.toLowerCase()} to the stored value.`;
      }
    } else if (isKey(data, 'ctrl+s')) {
      if (!this.dirty) this.#notice = 'Nothing to save: the draft matches the stored configuration.';
      else this.#mode = { kind: 'review' };
    } else if (data === 'r' && this.#conflict) {
      this.#config = this.#conflict;
      this.#conflict = undefined;
      this.#prune();
      this.#notice = 'Loaded the Platform’s values; your draft is kept on top. Review it before saving again.';
    } else if (data === 'r') {
      this.#reloads++;
      this.#notice = RELOADING;
    } else return false;
    if (!isKey(data, 'pageDown') && !isKey(data, 'pageUp') && (isKey(data, 'up') || isKey(data, 'down')))
      this.#scroll = 0;
    this.changed();
    return true;
  }

  #edit(field: Field) {
    this.#pick = 0;
    this.#scroll = 0;
    if (field === 'name') {
      const input = new TextField({
        onSubmit: value => {
          if (!value.trim()) {
            this.#notice = 'A name is required.';
            this.changed();
            return;
          }
          this.#set('name', value.trim());
          this.#close();
        },
      });
      input.value = this.#value('name') ?? '';
      this.#mode = { kind: 'line', field: input };
    } else if (field === 'description') {
      const area = new TextArea({ placeholder: 'Describe the agent' });
      area.value = this.#value('description') ?? '';
      this.#mode = { kind: 'text', field: 'description', area };
    } else if (field === 'instructions' && this.#config!.instructionsReadOnly) {
      this.#notice = 'The Platform returned only the resolved instructions, so they are read-only here.';
    } else if (field === 'instructions') {
      const instructions = this.#value('instructions') as PlatformStoredInstructions;
      if (typeof instructions === 'string') {
        const area = new TextArea();
        area.value = instructions;
        this.#mode = { kind: 'text', field: 'instructions', area };
      } else {
        this.#blockCursor = 0;
        this.#mode = { kind: 'blocks' };
      }
    } else if (field === 'codeMode') this.#set('codeMode', !this.#value('codeMode'));
    else {
      const chosen = this.#chosen(field);
      const { choices } = this.#choices(field);
      this.#pick = Math.max(0, field === 'model' ? choices.findIndex(choice => chosen.includes(choice.id)) : 0);
      this.#mode = { kind: 'pick', field };
    }
  }

  #blocksKey(data: string): boolean {
    const blocks = this.#value('instructions') as Block[];
    const index = Math.min(this.#blockCursor, blocks.length - 1);
    const move = (to: number) => {
      if (to < 0 || to >= blocks.length) return;
      const next = [...blocks];
      [next[index], next[to]] = [next[to]!, next[index]!];
      this.#set('instructions', next);
      this.#blockCursor = to;
    };
    if (isKey(data, 'escape')) this.#mode = { kind: 'fields' };
    else if (isKey(data, 'up')) this.#blockCursor = Math.max(0, index - 1);
    else if (isKey(data, 'down')) this.#blockCursor = Math.min(blocks.length - 1, index + 1);
    else if (data === '[') move(index - 1);
    else if (data === ']') move(index + 1);
    else if (isKey(data, 'enter')) {
      const current = blocks[index]!;
      if (!isKnownInstructionBlock(current))
        this.#notice = `Block ${index + 1} is a ${safeText(current.type)} block, which this workspace can't edit; it is kept exactly as stored. Edit it in Mastra Platform.`;
      else if (current.type === 'prompt_block_ref') {
        const input = new TextField({
          placeholder: 'Prompt block ID',
          onSubmit: value => {
            const id = value.trim();
            if (!id) {
              this.#notice = 'A prompt block reference needs an ID.';
              this.changed();
              return;
            }
            const next = [...(this.#value('instructions') as Block[])];
            next[index] = { ...current, id };
            this.#set('instructions', next);
            this.#mode = { kind: 'blocks' };
            this.changed();
          },
        });
        input.value = current.id;
        this.#mode = { kind: 'block-ref', index, field: input };
      } else {
        const area = new TextArea();
        area.value = current.content;
        this.#mode = { kind: 'block-text', index, area };
      }
    } else return false;
    this.changed();
    return true;
  }

  #pickKey(field: 'model' | 'connectionIds' | 'skillIds' | 'builtinTools', data: string): boolean {
    const { choices } = this.#choices(field);
    const index = Math.min(this.#pick, Math.max(0, choices.length - 1));
    const choice = choices[index];
    if (isKey(data, 'escape')) this.#mode = { kind: 'fields' };
    else if (isKey(data, 'up')) this.#pick = Math.max(0, index - 1);
    else if (isKey(data, 'down')) this.#pick = Math.min(choices.length - 1, index + 1);
    else if (field === 'skillIds' && data === 'n' && this.#skills.hasMore) (this.#skills.page++, (this.#pick = 0));
    else if (field === 'skillIds' && data === 'p' && this.#skills.page > 0) (this.#skills.page--, (this.#pick = 0));
    else if (field === 'model' && isKey(data, 'enter')) {
      if (choice) this.#set('model', choice.id);
      this.#mode = { kind: 'fields' };
    } else if (field !== 'model' && isKey(data, 'enter')) this.#mode = { kind: 'fields' };
    else if (field !== 'model' && data === ' ' && choice) {
      const chosen = this.#chosen(field);
      if (chosen.includes(choice.id))
        this.#set(
          field,
          chosen.filter(id => id !== choice.id),
        );
      else if (choice.locked) this.#notice = `${choice.label} is ${choice.note}; it can only be removed.`;
      else this.#set(field, [...chosen, choice.id]);
    } else return false;
    this.changed();
    return true;
  }

  async #save() {
    const baseline = this.#config!;
    const draft = this.#draft;
    this.#saves++;
    this.#refreshDuringSave = false;
    this.#mode = { kind: 'saving' };
    this.#notice = 'Saving…';
    this.#warning = '';
    this.changed();
    try {
      const result = await this.agent.configuration.update(baseline, draft);
      if (this.disposed) return;
      this.#config = result.config;
      this.#draft = {};
      this.#notice = result.changed.length
        ? `Saved ${result.changed.map(label).join(', ')}; showing the configuration read back from the Platform.`
        : 'Nothing to save: the Platform already has these values.';
      if (result.runtimeWarning) this.#warning = describeError(result.runtimeWarning);
      this.handlers.onSaved();
    } catch (error) {
      if (this.disposed) return;
      if (error instanceof PlatformAgentConfigConflictError) {
        this.#conflict = error.current;
        this.#notice = `Not saved: ${error.fields.map(label).join(', ')} changed on the Platform since you loaded it. r loads the Platform's values; your draft stays.`;
      } else if (published(error)) {
        this.#draft = {};
        this.#warning = describeError(error);
        this.#notice = 'Saved. r reloads the configuration.';
        this.handlers.onSaved();
      } else this.#notice = `Not saved: ${describeError(error)}`;
      // The save read nothing back, so do the refresh that was asked for while it ran.
      if (this.#refreshDuringSave && !(error instanceof PlatformAgentConfigConflictError)) this.#reloads++;
    } finally {
      this.#refreshDuringSave = false;
      if (!this.disposed) {
        this.#mode = { kind: 'fields' };
        this.changed();
      }
    }
  }

  // ── rendering ─────────────────────────────────────────────────────────────────────────────────

  #summary(field: Field): string {
    const config = this.#config!;
    switch (field) {
      case 'name':
        return safeText(this.#value('name') ?? '');
      case 'description':
        return safeText((this.#value('description') ?? '').split('\n')[0] || '(none)');
      case 'instructions': {
        const value = this.#value('instructions') as PlatformStoredInstructions;
        const shape = typeof value === 'string' ? `text · ${value.split('\n').length} lines` : `${value.length} blocks`;
        return config.instructionsReadOnly ? `${shape} · read-only` : shape;
      }
      case 'model':
        return safeText(this.#value('model') ?? 'Platform default');
      case 'connectionIds': {
        const ids = this.#value('connectionIds') ?? [];
        const usable = new Set((this.#connections.items ?? []).map(row => row.id));
        const gone = this.#connections.items ? ids.filter(id => !usable.has(id)).length : 0;
        return `${ids.length} attached${gone ? ` · ${gone} unavailable` : ''}`;
      }
      case 'skillIds': {
        const ids = this.#value('skillIds') ?? [];
        // Only the whole catalog can tell a gone skill from one on another page.
        const skills = this.#skills;
        const known =
          skills.items && skills.page === 0 && !skills.hasMore
            ? new Set(skills.items.map(skill => skill.id))
            : undefined;
        const gone = known ? ids.filter(id => !known.has(id)).length : 0;
        return `${ids.length} attached${gone ? ` · ${gone} gone` : ''}`;
      }
      case 'builtinTools':
        return this.#value('builtinTools') ? `${this.#builtinTools().length} chosen` : 'Platform defaults';
      case 'codeMode':
        return this.#value('codeMode') ? 'on' : 'off';
    }
  }

  render(width: number, height: number, focused: boolean): string[] {
    const { theme } = this.env;
    const config = this.#config;
    if (!config) return stateView(theme, width, this.#state);
    const changes = Object.keys(this.#draft).length;
    const title =
      paint(`${safeText(config.name)} · configuration`, { color: theme.text, bold: true }) +
      paint(changes ? ` · ${changes} unsaved ${changes === 1 ? 'change' : 'changes'}` : ' · saved', {
        color: changes ? theme.warning : theme.muted,
      });
    const top = [fitLine(title, width)];
    if (this.#notice) top.push(...wrap(paint(safeText(this.#notice), { color: theme.warning }), width).slice(0, 2));
    if (this.#warning) top.push(...wrap(paint(this.#warning, { color: theme.error }), width).slice(0, 3));
    top.push(rule(width, theme.borderMuted));
    const hints = fitLine(paint(this.#hints(), { color: theme.muted }), width);
    const bodyHeight = Math.max(1, height - top.length - 1);
    if (this.#mode.kind === 'review' || this.#mode.kind === 'saving')
      return [...top, ...block(this.#review(width).slice(0, bodyHeight), bodyHeight), hints];
    const listWidth = Math.min(34, Math.max(24, Math.floor(width * 0.32)));
    const detailWidth = Math.max(10, width - listWidth - 3);
    const editing = this.#mode.kind !== 'fields';
    const list = FIELDS.map((field, index) => {
      const selected = index === this.#cursor;
      const marker = field.id in this.#draft ? paint('● ', { color: theme.warning }) : '  ';
      const line = `${selected ? '▸' : ' '}${marker}${field.label}`;
      return [
        paint(fitLine(line, listWidth, selected && focused && !editing), {
          color: selected ? theme.accent : theme.text,
          bold: selected,
          background: selected && focused && !editing ? theme.selectedBackground : undefined,
        }),
        paint(fitLine(`    ${this.#summary(field.id)}`, listWidth), { color: theme.muted }),
      ];
    }).flat();
    const border = paint(' │ ', { color: editing && focused ? theme.accent : theme.borderMuted });
    const detail = this.#detail(detailWidth, bodyHeight, focused);
    const body = columns(
      [
        { lines: list, width: listWidth },
        { lines: Array.from({ length: bodyHeight }, () => border), width: 3 },
        { lines: detail, width: detailWidth },
      ],
      bodyHeight,
    );
    return [...top, ...body, hints];
  }

  #hints(): string {
    switch (this.#mode.kind) {
      case 'fields':
        return `↑↓ field · Enter edit · u revert field · Ctrl+S review & save · r reload${this.#conflict ? ' Platform values' : ''} · Esc back to chat`;
      case 'text':
      case 'block-text':
        return 'Enter new line · Esc done (kept in the draft, not saved)';
      case 'line':
      case 'block-ref':
        return 'Enter done · Esc cancel';
      case 'blocks':
        return '↑↓ block · Enter edit · [ ] move block · Esc done';
      case 'pick':
        return this.#mode.field === 'model'
          ? '↑↓ model · Enter choose · Esc cancel'
          : `↑↓ select · Space attach/detach · Enter done${this.#mode.field === 'skillIds' ? ' · n/p page' : ''}`;
      case 'review':
        return 'y save these changes · n or Esc keep editing';
      case 'saving':
        return 'Saving…';
    }
  }

  #detail(width: number, height: number, focused: boolean): string[] {
    const { theme } = this.env;
    const mode = this.#mode;
    const muted = (text: string) => wrap(paint(text, { color: theme.muted }), width);
    const text = (value: string) => wrap(paint(safeText(value), { color: theme.text }), width);
    const config = this.#config!;
    if (mode.kind === 'line') return ['Name', '', mode.field.render(width, focused, theme)];
    if (mode.kind === 'text' || mode.kind === 'block-text') {
      const label =
        mode.kind === 'block-text'
          ? `Block ${mode.index + 1} · ${blockKind((this.#value('instructions') as Block[])[mode.index]!)}`
          : mode.field === 'description'
            ? 'Description'
            : 'Instructions';
      return [paint(label, { bold: true }), '', ...mode.area.render(width, Math.max(1, height - 2), focused, theme)];
    }
    if (mode.kind === 'block-ref')
      return [
        paint(`Block ${mode.index + 1} · prompt block reference`, { bold: true }),
        ...muted('The ID of the stored prompt block. Its rules are kept as stored.'),
        '',
        mode.field.render(width, focused, theme),
      ];
    if (mode.kind === 'blocks') {
      const blocks = this.#value('instructions') as Block[];
      const lines = [paint('Instruction blocks, in order', { bold: true }), ''];
      blocks.forEach((item, index) => {
        const selected = index === this.#blockCursor;
        lines.push(
          paint(fitLine(`${selected ? '▸' : ' '} ${index + 1}. ${blockKind(item)}`, width, selected && focused), {
            color: !isKnownInstructionBlock(item) ? theme.muted : selected ? theme.accent : theme.text,
            background: selected && focused ? theme.selectedBackground : undefined,
          }),
          paint(fitLine(`     ${blockSummary(item)}`, width), { color: theme.muted }),
        );
      });
      return lines;
    }
    if (mode.kind === 'pick') {
      const { choices, state } = this.#choices(mode.field);
      const chosen = this.#chosen(mode.field);
      const lines: string[] = [];
      if (mode.field === 'connectionIds')
        lines.push(
          ...muted(
            "Project-wide connections. The Platform saves only connections it can use, so remove unavailable ones to change this list. The agent's own accounts are under Connections › Agent.",
          ),
        );
      if (mode.field === 'builtinTools' && !this.#draft.builtinTools && !config.builtinTools)
        lines.push(...muted('Using the Platform’s defaults; choosing tools saves an explicit list.'));
      if (mode.field === 'skillIds')
        lines.push(
          ...muted(
            `Stored skills · page ${this.#skills.page + 1}${this.#skills.hasMore ? ', more' : ''} · ${this.#skills.total} in all`,
          ),
        );
      if (state && !(state.kind === 'loading' && choices.length)) lines.push(...stateView(theme, width, state));
      lines.push('');
      const room = Math.max(1, Math.floor((height - lines.length) / 2));
      const start = Math.max(0, this.#pick - room + 1);
      choices.slice(start, start + room).forEach((choice, offset) => {
        const index = start + offset;
        const selected = index === this.#pick;
        const box =
          mode.field === 'model'
            ? chosen.includes(choice.id)
              ? '◉'
              : '○'
            : chosen.includes(choice.id)
              ? '[x]'
              : '[ ]';
        lines.push(
          paint(fitLine(`${selected ? '▸' : ' '} ${box} ${choice.label}`, width, selected && focused), {
            color: choice.locked ? theme.warning : selected ? theme.accent : theme.text,
            background: selected && focused ? theme.selectedBackground : undefined,
          }),
          paint(fitLine(`      ${choice.note ?? ''}`, width), { color: theme.muted }),
        );
      });
      return lines;
    }
    // Fields mode: the selected field's stored and drafted values.
    const field = FIELDS[this.#cursor]!.id;
    const lines: string[] = [paint(FIELDS[this.#cursor]!.label, { bold: true })];
    const drafted = field in this.#draft;
    if (drafted) lines.push(paint('Changed in the draft; not saved yet.', { color: theme.warning }));
    lines.push('');
    if (field === 'instructions') {
      const value = this.#value('instructions') as PlatformStoredInstructions;
      if (typeof value === 'string') lines.push(...text(value));
      else
        value.forEach((item, index) =>
          lines.push(
            fitLine(`${index + 1}. ${blockKind(item)}`, width),
            ...wrap(paint(`   ${blockSummary(item)}`, { color: theme.muted }), width),
          ),
        );
      lines.push('', paint('Resolved, as the agent runs it (read-only)', { color: theme.secondary, bold: true }));
      if (drafted) lines.push(...muted('Shows the saved instructions; it updates after saving.'));
      lines.push(...wrap(paint(safeText(config.resolvedInstructions ?? ''), { color: theme.muted }), width));
    } else if (field === 'description') lines.push(...text(this.#value('description') || '(none)'));
    else if (field === 'connectionIds' || field === 'skillIds' || field === 'builtinTools') {
      const { choices } = this.#choices(field);
      const chosen = this.#chosen(field);
      for (const id of chosen) {
        const choice = choices.find(item => item.id === id);
        lines.push(
          paint(fitLine(`• ${choice?.label ?? safeText(id)}`, width), {
            color: choice?.locked ? theme.warning : theme.text,
          }),
        );
        if (choice?.note) lines.push(paint(fitLine(`  ${choice.note}`, width), { color: theme.muted }));
      }
      if (!chosen.length) lines.push(paint('None', { color: theme.muted }));
      if (field === 'builtinTools' && !this.#value('builtinTools'))
        lines.push('', ...muted('The Platform’s defaults; no list is stored.'));
      if (field === 'connectionIds')
        lines.push('', ...muted(`Agent tools now: ${config.tools.map(safeText).join(', ')}`));
    } else lines.push(...text(this.#summary(field)));
    return lines.slice(Math.min(this.#scroll, Math.max(0, lines.length - height)));
  }

  #review(width: number): string[] {
    const { theme } = this.env;
    const config = this.#config!;
    const minus = (value: string) => wrap(paint(`- ${safeText(value)}`, { color: theme.error }), width);
    const plus = (value: string) => wrap(paint(`+ ${safeText(value)}`, { color: theme.success }), width);
    const lines = [
      paint('Review changes', { bold: true }),
      ...wrap(paint(RACE_NOTE, { color: theme.muted }), width),
      '',
    ];
    for (const field of FIELDS.filter(item => item.id in this.#draft)) {
      lines.push(paint(field.label, { color: theme.accent, bold: true }));
      const before = storedValue(config, field.id);
      const after = this.#draft[field.id];
      if (Array.isArray(before) && Array.isArray(after) && field.id !== 'instructions') {
        for (const id of before as string[]) if (!(after as string[]).includes(id)) lines.push(...minus(id));
        for (const id of after as string[]) if (!(before as string[]).includes(id)) lines.push(...plus(id));
      } else if (field.id === 'builtinTools' && !before) {
        lines.push(...minus('Platform defaults'), ...(after as string[]).flatMap(plus));
      } else if (field.id === 'instructions') {
        const render = (value: unknown) =>
          typeof value === 'string'
            ? value.split('\n')
            : (value as Block[]).map((item, index) => `${index + 1}. ${blockKind(item)} ${blockSummary(item)}`);
        const old = render(before);
        const next = render(after);
        for (const line of old) if (!next.includes(line)) lines.push(...minus(line));
        for (const line of next) if (!old.includes(line)) lines.push(...plus(line));
        if (old.length === next.length && old.every(line => next.includes(line)))
          lines.push(paint('  blocks reordered', { color: theme.muted }));
      } else lines.push(...minus(String(before ?? '(none)')), ...plus(String(after ?? '(none)')));
      lines.push('');
    }
    if (this.#mode.kind === 'saving') lines.push(paint('Saving…', { color: theme.warning }));
    return lines;
  }
}

const RELOADING = 'Reloading the stored configuration…';

function label(field: Field): string {
  return FIELDS.find(item => item.id === field)?.label.toLowerCase() ?? field;
}

/** A save the Platform accepted whose read-back failed: the draft is published and must not be sent again. */
function published(error: unknown): boolean {
  return (
    error instanceof MastraPlatformError && (error.body as { published?: unknown } | undefined)?.published === true
  );
}
