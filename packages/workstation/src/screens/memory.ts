import type {
  MastraProject,
  MemoryMessage,
  MemoryThread,
  PlatformAgent,
  PlatformMemoryInspection,
} from '@mastra/platform';
import { errorState } from '../components/chrome.js';
import { isKey } from '../components/keys.js';
import type { Env } from '../components/screen.js';
import { fitLine, paint } from '../components/style.js';
import { TextField } from '../components/text-field.js';
import { messageText } from '../conversation.js';
import { formatTime, payloadText, redactValue, wrapLines } from '../format.js';
import type { MemoryLink } from '../navigation.js';
import type { Theme } from '../theme.js';
import { activityPanel, conversationPanel } from './browse-charts.js';
import type { Turn } from './browse-charts.js';
import { BrowseScreen } from './browse.js';
import type { BrowseRow, Level } from './browse.js';
import { clean, orDash } from './infrastructure.js';

type MemoryInstance = Awaited<ReturnType<MastraProject['memoryInstances']['list']>>[number];
type ObservationalMemory = Awaited<ReturnType<PlatformAgent['readObservationalMemory']>>;
type MemoryConfig = Awaited<ReturnType<PlatformAgent['readMemoryConfig']>>;

const PER_PAGE = 20;
const time = (value: string | Date | null | undefined) =>
  value ? formatTime(value instanceof Date ? value.toISOString() : value) : '—';

/** Time of day only, for message rows where the date is in the detail pane. */
const clock = (value?: string | Date) => time(value).split(' ')[1] ?? time(value);
const page = (cursor: string | undefined) => (cursor ? Number(cursor) : 0);
const WORKING_MEMORY = 'Not available: Platform Memory does not keep working memory.';

/** Message text as a conversation shows it: text and tool names only, never reasoning, redacted and bounded. */
function shownText(message: MemoryMessage): string {
  return payloadText(messageText({ parts: message.parts }) || message.content);
}

function metadataLines(theme: Theme, width: number, metadata: Record<string, unknown> | null | undefined): string[] {
  if (!metadata || !Object.keys(metadata).length) return [paint('No metadata.', { color: theme.muted })];
  return wrapLines(
    paint(payloadText(JSON.stringify(redactValue(metadata), null, 2)), { color: theme.secondary }),
    width,
  );
}

function heading(theme: Theme, width: number, text: string): string {
  return fitLine(paint(text, { color: theme.accent, bold: true }), width);
}

/**
 * A project's Memory, read-only: instances, an end user's threads, a thread's messages a page at a
 * time, and the observational memory a managed agent keeps for a thread. Nothing here writes, and
 * working memory, which Platform Memory doesn't support, is shown as unavailable rather than empty.
 */
export class Memory extends BrowseScreen {
  #inspections = new Map<string, PlatformMemoryInspection>();
  #agentsInstance?: Promise<string | undefined>;
  #linkId = 0;

  constructor(
    env: Env,
    private readonly project: MastraProject,
  ) {
    super(env, {
      crumb: 'Memory',
      noun: 'instances',
      empty: 'This project has no Memory instances.',
      widths: [16, 12, 12],
      header: ['name', 'status', 'used by'],
      load: async () => {
        const [instances, agents] = await Promise.all([
          project.memoryInstances.list(),
          this.#agentsInstanceId().catch(() => undefined),
        ]);
        return { rows: instances.map(instance => this.#instanceRow(instance, instance.id === agents)) };
      },
    });
    this.changed();
  }

  protected note(): string {
    return 'Read-only. Threads and messages as stored; observational memory is read through a managed agent.';
  }

  #agentsInstanceId(): Promise<string | undefined> {
    const lookup = (this.#agentsInstance ??= this.project.getAgentMemoryInstanceId());
    return lookup.then(
      id => {
        if (!id) this.#agentsInstance = undefined;
        return id;
      },
      error => {
        this.#agentsInstance = undefined;
        throw error;
      },
    );
  }

  #inspect(instanceId: string): PlatformMemoryInspection {
    let inspection = this.#inspections.get(instanceId);
    if (!inspection) {
      inspection = this.project.inspectMemory(instanceId);
      this.#inspections.set(instanceId, inspection);
    }
    return inspection;
  }

  /** Opens the thread a conversation keeps its memory in, as the Platform reports the agents' instance. */
  set link(link: MemoryLink) {
    const id = ++this.#linkId;
    this.banner = { kind: 'loading', message: 'Finding the memory instance the managed agents use…' };
    this.reset([]);
    this.#agentsInstanceId().then(
      instanceId => {
        if (id !== this.#linkId) return;
        if (!instanceId) {
          this.banner = {
            kind: 'pending',
            message: "The managed agents' memory is not set up yet, so this thread has no hosted memory to read.",
          };
        } else {
          this.banner = undefined;
          this.reset([
            this.#threads(instanceId, true, link.resourceId),
            this.#messages(
              instanceId,
              true,
              { id: link.threadId, resourceId: link.resourceId },
              { id: link.agentId, name: link.agentName },
            ),
          ]);
        }
        this.changed();
      },
      error => {
        if (id !== this.#linkId) return;
        this.banner = errorState(error);
        this.changed();
      },
    );
  }

  protected override onRefresh(): void {
    if (this.banner && this.banner.kind !== 'loading') {
      this.banner = undefined;
      this.changed();
    }
    super.onRefresh();
  }

  protected override sectionKey(data: string): boolean {
    if (this.banner && isKey(data, 'escape')) {
      this.banner = undefined;
      this.reset([]);
      return true;
    }
    return false;
  }

  #instanceRow(instance: MemoryInstance, agents: boolean): BrowseRow {
    const ready = instance.status === 'ready';
    const name = clean(instance.name || instance.id);
    return {
      id: instance.id,
      name,
      status: clean(instance.status),
      cells: [name, clean(instance.status), agents ? 'agents' : 'your code'],
      details: [
        ['Name', name],
        ['ID', clean(instance.id)],
        ['Status', clean(instance.status)],
        ...(instance.error ? ([['Error', clean(instance.error)]] as [string, string][]) : []),
        ['Used by', agents ? "The project's managed agents" : 'Your deployed code'],
        ['Environment', orDash(instance.environmentId)],
        ['Region', orDash(instance.region)],
        ['Created', time(instance.createdAt)],
        ['Updated', time(instance.updatedAt)],
        ['Working memory', WORKING_MEMORY],
        ['Contents', ready ? 'Enter to read threads' : 'Readable once the instance is ready.'],
      ],
      ...(ready && { openLabel: 'Enter threads', open: () => this.#threads(instance.id, agents) }),
    };
  }

  #threads(instanceId: string, agents: boolean, resourceId?: string): Level {
    return {
      crumb: resourceId ? `${clean(instanceId)} › user ${clean(resourceId)}` : clean(instanceId),
      noun: 'threads',
      empty: resourceId ? `No threads for ${clean(resourceId)}.` : 'This instance has no threads yet.',
      widths: [18, 14, 19],
      header: ['title', 'user', 'updated'],
      panel: (rows, width, theme) =>
        activityPanel(
          'activity',
          'threads',
          rows.flatMap(row => (row.at ? [{ at: Date.parse(row.at), group: row.cells[1] ?? '' }] : [])),
          width,
          theme,
        ),
      keys: [
        {
          key: 'f',
          label: resourceId ? 'f change user' : 'f filter by user',
          always: true,
          run: () => {
            const field = new TextField({
              placeholder: 'resource ID of an end user; empty shows everyone',
              onSubmit: text => {
                this.editor = undefined;
                this.replace(this.#threads(instanceId, agents, text.trim() || undefined));
              },
            });
            field.value = resourceId ?? '';
            this.editor = {
              label: 'user',
              field,
              help: 'Threads belong to the end user (resource) they were held with',
            };
          },
        },
      ],
      load: async (cursor, signal) => {
        const result = await this.#inspect(instanceId).listThreads({
          resourceId,
          page: page(cursor),
          perPage: PER_PAGE,
          signal,
        });
        return {
          next: result.hasMore ? String(result.page + 1) : null,
          note: resourceId ? `Only threads of ${clean(resourceId)}.` : undefined,
          rows: result.threads.map(thread => this.#threadRow(instanceId, agents, thread)),
        };
      },
    };
  }

  #threadRow(instanceId: string, agents: boolean, thread: MemoryThread): BrowseRow {
    const title = thread.title ? clean(thread.title) : clean(thread.id);
    return {
      id: thread.id,
      name: title,
      status: 'ready',
      at: thread.updatedAt,
      cells: [title, clean(thread.resourceId), time(thread.updatedAt)],
      details: [
        ['Title', thread.title ? clean(thread.title) : '—'],
        ['Thread', clean(thread.id)],
        ['User', clean(thread.resourceId)],
        ['Created', time(thread.createdAt)],
        ['Updated', time(thread.updatedAt)],
        ['Working memory', WORKING_MEMORY],
      ],
      more: width => [
        heading(this.env.theme, width, 'Metadata'),
        ...metadataLines(this.env.theme, width, thread.metadata),
      ],
      openLabel: 'Enter messages',
      open: () => this.#messages(instanceId, agents, thread),
    };
  }

  #messages(
    instanceId: string,
    agents: boolean,
    thread: Pick<MemoryThread, 'id' | 'resourceId'> & { title?: string | null },
    agent?: { id: string; name: string },
  ): Level {
    // What the conversation chart needs of each loaded message, by message ID.
    const turns = new Map<string, Turn>();
    return {
      crumb: thread.title ? clean(thread.title) : clean(thread.id),
      noun: 'messages',
      empty: 'This thread has no messages.',
      widths: [10, 8, 30],
      header: ['role', 'at', 'text'],
      panel: (rows, width, theme) =>
        conversationPanel(
          rows.flatMap(row => turns.get(row.id) ?? []),
          width,
          theme,
        ),
      keys: [
        {
          key: 'o',
          label: 'o observations',
          always: true,
          run: () => {
            if (!agents) return this.#notObserved();
            return agent ? this.#observations(agent.id, clean(agent.name), thread) : this.#observers(thread);
          },
        },
      ],
      load: async (cursor, signal) => {
        const result = await this.#inspect(instanceId).listMessages(thread.id, {
          page: page(cursor),
          perPage: PER_PAGE,
          order: 'asc',
          signal,
        });
        return {
          next: result.hasMore ? String(result.page + 1) : null,
          rows: result.messages.map(message => {
            const text = shownText(message);
            const first = text.split('\n')[0] ?? '';
            const hidden = message.parts.filter(part => part.type === 'reasoning').length;
            const role = message.role === 'signal' && message.type ? message.type : message.role;
            turns.set(message.id, {
              role,
              length: text.length,
              at: new Date(message.createdAt).getTime(),
              tools: message.parts.filter(part => part.type.startsWith('tool')).length,
            });
            return {
              id: message.id,
              name: clean(message.id),
              status: message.role === 'assistant' ? 'ready' : 'queued',
              // Managed agents store what the user sent as a `signal` of type `user`.
              cells: [clean(role), clock(message.createdAt), first],
              details: [
                ['Message', clean(message.id)],
                ['Role', clean(message.role)],
                ...(message.type ? ([['Type', clean(message.type)]] as [string, string][]) : []),
                ['Created', time(message.createdAt)],
                ['Parts', message.parts.map(part => clean(part.type)).join(', ') || '—'],
                ...(hidden
                  ? ([['Reasoning', `${hidden} part${hidden === 1 ? '' : 's'}, not shown`]] as [string, string][])
                  : []),
              ],
              more: width => [
                heading(this.env.theme, width, 'Text'),
                ...(text
                  ? wrapLines(paint(text, { color: this.env.theme.text }), width)
                  : [paint('No text in this message.', { color: this.env.theme.muted })]),
                '',
                heading(this.env.theme, width, 'Metadata'),
                ...metadataLines(this.env.theme, width, message.metadata),
              ],
            } satisfies BrowseRow;
          }),
        };
      },
    };
  }

  #notObserved(): Level {
    return {
      crumb: 'Observations',
      noun: 'observations',
      empty: '',
      load: async () => ({
        lines: width => [
          ...wrapLines(
            paint(
              'Observational memory is read through a managed agent, and only the managed agents’ instance has agents. This instance belongs to your deployed code.',
              { color: this.env.theme.muted },
            ),
            width,
          ),
        ],
      }),
    };
  }

  /** The agents that could observe this thread, with whether their memory observes. */
  #observers(thread: Pick<MemoryThread, 'id' | 'resourceId'>): Level {
    return {
      crumb: 'Observations',
      noun: 'agents',
      empty: 'This project has no managed agents.',
      widths: [18, 22],
      load: async () => {
        const agents = Object.entries(await this.project.listAgents());
        const rows = await Promise.all(
          agents.map(async ([id, info]): Promise<BrowseRow> => {
            const name = clean(info.name ?? id);
            let config: MemoryConfig | undefined;
            let failure: string | undefined;
            try {
              config = await (await this.project.getAgent(id)).readMemoryConfig();
            } catch (error) {
              failure = errorState(error).message;
            }
            const om = config?.config?.observationalMemory;
            const on = Boolean(om && (om as { enabled?: boolean }).enabled !== false);
            return {
              id,
              name,
              status: failure ? 'failed' : on ? 'ready' : 'stopped',
              cells: [name, failure ? 'could not read' : on ? 'observes' : 'does not observe'],
              details: [
                ['Agent', name],
                ['ID', clean(id)],
                [
                  'Observes',
                  failure ? clean(failure) : on ? 'yes, observational memory is on' : 'no, observational memory is off',
                ],
                ...(on && om
                  ? ([
                      ['Scope', orDash((om as { scope?: string }).scope)],
                      [
                        'Observes after',
                        `${orDash(String((om as { messageTokens?: number }).messageTokens ?? ''))} message tokens`,
                      ],
                    ] as [string, string][])
                  : []),
              ],
              ...(on && { openLabel: 'Enter read', open: () => this.#observations(id, name, thread) }),
            };
          }),
        );
        return {
          note: 'Choose the agent whose observations of this thread to read.',
          rows,
        };
      },
    };
  }

  #observations(agentId: string, name: string, thread: Pick<MemoryThread, 'id' | 'resourceId'>): Level {
    return {
      crumb: `${name} observations`,
      noun: 'observations',
      empty: '',
      load: async () => {
        const agent = await this.project.getAgent(agentId);
        const result: ObservationalMemory = await agent.readObservationalMemory({
          resourceId: thread.resourceId,
          threadId: thread.id,
          limit: 5,
        });
        return {
          poll: Boolean(result.record?.isObserving || result.record?.isReflecting),
          lines: width => observationLines(this.env.theme, width, result),
        };
      },
    };
  }
}

function observationLines(theme: Theme, width: number, result: ObservationalMemory): string[] {
  const record = result.record;
  if (!record) return [paint('This agent has not observed this thread yet.', { color: theme.muted })];
  const field = (label: string, value: string) =>
    wrapLines(value, Math.max(1, width - 15)).map((part, index) =>
      fitLine(
        paint(index ? ' '.repeat(15) : label.padEnd(15), { color: theme.muted }) + paint(part, { color: theme.text }),
        width,
      ),
    );
  const state = record.isObserving ? 'observing now' : record.isReflecting ? 'reflecting now' : 'idle';
  return [
    ...field('Scope', `${clean(record.scope)}${record.threadId ? ` · thread ${clean(record.threadId)}` : ''}`),
    ...field('User', clean(record.resourceId)),
    ...field('State', state),
    ...field('Generation', `${record.generationCount} (${clean(record.originType)})`),
    ...field(
      'Tokens',
      `${record.observationTokenCount} in observations · ${record.pendingMessageTokens} unobserved · ${record.totalTokensObserved} observed in total`,
    ),
    ...field('Last observed', time(record.lastObservedAt as string | undefined)),
    ...field('Updated', time(record.updatedAt as string)),
    ...field('Earlier', `${result.history?.length ?? 0} generation${result.history?.length === 1 ? '' : 's'} kept`),
    '',
    heading(theme, width, 'Observations'),
    ...(record.activeObservations
      ? wrapLines(paint(payloadText(record.activeObservations), { color: theme.secondary }), width)
      : [paint('No observations yet.', { color: theme.muted })]),
    ...(record.bufferedObservationChunks?.length
      ? [
          '',
          paint(`${record.bufferedObservationChunks.length} buffered chunks not yet merged.`, { color: theme.muted }),
        ]
      : []),
  ];
}
