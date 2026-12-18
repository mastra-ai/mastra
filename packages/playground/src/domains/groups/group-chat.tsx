import { Avatar } from '@mastra/playground-ui/components/Avatar';
import { Button } from '@mastra/playground-ui/components/Button';
import { Input } from '@mastra/playground-ui/components/Input';
import { MarkdownRenderer } from '@mastra/playground-ui/components/MarkdownRenderer';
import { Notice } from '@mastra/playground-ui/components/Notice';
import { RelativeTimestamp } from '@mastra/playground-ui/components/RelativeTimestamp';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useMastraClient } from '@mastra/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUp,
  AtSign,
  ListTodo,
  MessageSquarePlus,
  MessagesSquare,
  Paperclip,
  SquarePen,
  Users,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { TaskBoard, TaskCard } from './task-board';
import { AgentChannels } from '@/domains/agents/components/agent-channels/agent-channels';

type Snapshot = {
  rooms: {
    id: string;
    title?: string;
    parentThreadId?: string;
    parentMessageId?: string;
    updatedAt: string | Date;
  }[];
  room?: {
    id: string;
    handles: string[];
    messages: { id: string; sender: string; content: string; taskId?: string }[];
    waiting?: { handle: string; messageId: string };
    resolved: boolean;
    parent?: { threadId: string; messageId: string };
  };
};

type Command = { id?: string; title?: string; messageId?: string; content?: string };
type ManagedRoom = NonNullable<Snapshot['room']>;
function responders(text: string, room: ManagedRoom) {
  return room.handles.filter(n => new RegExp(`(^|\\s)@${n}\\b`, 'i').test(text));
}
/** Bold the room's @handles so references stand out from prose. */
function withMentions(text: string, handles: string[]) {
  if (!handles.length) return text;
  return text.replace(new RegExp(`(^|[\\s(])@(${handles.join('|')})\\b`, 'g'), '$1**@$2**');
}
/** One line of plain text for list previews. */
function preview(text: string) {
  return text
    .replace(/[*_`#>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
const participation: Record<string, string> = {
  mention: 'Replies when mentioned',
  observe: 'Watches every message, speaks up when needed',
  always: 'Replies to every message',
};
function visibleMessages(room: ManagedRoom) {
  return room.messages.filter(m => m.sender === 'You' || m.content.trim() !== 'PASS');
}

function Face({ name, small }: { name: string; small?: boolean }) {
  return <Avatar name={name === 'You' ? 'You' : name} size={small ? 'xs' : 'sm'} />;
}

function ChatInput({
  room,
  send,
  busy,
  placeholder,
}: {
  room: ManagedRoom;
  send: (content: string) => Promise<void>;
  busy: boolean;
  placeholder?: string;
}) {
  const [draft, setDraft] = useState('');
  const [file, setFile] = useState<{ name: string; text: string }>();
  const [error, setError] = useState('');
  const [choice, choose] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const match = draft.match(/(?:^|\s)@([\w-]*)$/);
  const options = match ? room.handles.filter(name => name.startsWith(match[1].toLowerCase())) : [];
  function mention(name: string) {
    setDraft(draft.replace(/@[\w-]*$/, `@${name} `));
    choose(0);
    input.current?.focus();
  }
  return (
    <form
      className="relative mx-auto mb-4 w-[calc(100%-2rem)] max-w-3xl rounded-xl border border-border bg-card p-3 shadow-raised focus-within:border-border-strong"
      onSubmit={e => {
        e.preventDefault();
        if (busy || (!draft.trim() && !file)) return;
        const saved = { draft, file };
        setDraft('');
        setFile(undefined);
        choose(0);
        void send(
          [draft.trim(), file && `Attachment: ${file.name}\n\n${file.text}`].filter(Boolean).join('\n\n'),
        ).catch(() => {
          setDraft(saved.draft);
          setFile(saved.file);
        });
        input.current?.focus();
      }}
    >
      {options.length > 0 && (
        <div className="absolute bottom-full left-0 z-10 mb-2 grid w-48 rounded-lg border border-border bg-card p-1 shadow-overlay">
          {options.map((name, i) => (
            <button
              type="button"
              key={name}
              aria-pressed={i === choice}
              className="flex items-center gap-2 rounded-md p-2 hover:bg-fill-subtle aria-pressed:bg-fill"
              onClick={() => mention(name)}
            >
              <Face name={name} small />
              <Txt>@{name}</Txt>
            </button>
          ))}
        </div>
      )}
      <textarea
        ref={input}
        rows={2}
        aria-label={room.parent ? 'Reply in thread' : 'Message conversation'}
        placeholder={placeholder ?? (room.parent ? 'Reply in thread' : 'Message the group, or @mention an agent')}
        className="block field-sizing-content max-h-44 w-full resize-none bg-transparent text-body text-foreground outline-hidden"
        value={draft}
        onChange={e => {
          setDraft(e.target.value);
          choose(0);
        }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (options.length && ['ArrowDown', 'ArrowUp'].includes(e.key)) {
            e.preventDefault();
            choose((choice + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length);
          } else if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            if (options[choice]) mention(options[choice]);
            else e.currentTarget.form?.requestSubmit();
          }
        }}
      />
      <input
        hidden
        type="file"
        ref={picker}
        accept=".txt,.md"
        onChange={async e => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (!f) return;
          if (f.size > 16000 || !/\.(txt|md)$/i.test(f.name)) {
            setError('Choose a text or Markdown file up to 16 KB.');
            return;
          }
          setError('');
          setFile({ name: f.name, text: await f.text() });
        }}
      />
      {error && <p role="alert">{error}</p>}
      {file && (
        <Button
          type="button"
          variant="ghost"
          iconEnd={<X />}
          aria-label={`Remove ${file.name}`}
          onClick={() => setFile(undefined)}
        >
          {file.name}
        </Button>
      )}
      <div className="mt-2 flex items-center gap-1">
        <Button
          size="icon-md"
          type="button"
          variant="ghost"
          aria-label="Attach text file"
          onClick={() => picker.current?.click()}
        >
          <Paperclip />
        </Button>
        <Button
          size="icon-md"
          type="button"
          variant="ghost"
          aria-label="Mention agent"
          onClick={() => {
            setDraft(draft ? draft + ' @' : '@');
            choose(0);
            input.current?.focus();
          }}
        >
          <AtSign />
        </Button>
        <div className="ml-auto">
          <Button
            size="icon-md"
            type="submit"
            variant="primary"
            disabled={busy || (!draft.trim() && !file)}
            aria-label="Send"
          >
            <ArrowUp />
          </Button>
        </div>
      </div>
    </form>
  );
}

type Live = { sender: string; text: string };
function Transcript({
  groupId,
  boardId,
  room,
  rooms,
  run,
  pending,
  live = [],
  busy,
  origin,
  activity = [],
  note,
}: {
  groupId: string;
  boardId: string;
  room: ManagedRoom;
  rooms: Snapshot['rooms'];
  run: (cmd: Command) => Promise<void>;
  pending?: string;
  live?: Live[];
  busy: boolean;
  origin?: ManagedRoom['messages'][number];
  /** Participants working on a turn nobody in this tab started, e.g. from Slack or another tab. */
  activity?: string[];
  /** The latest handoff, shown while the next participant works. */
  note?: string;
}) {
  const log = useRef<HTMLDivElement>(null);
  const messages = visibleMessages(room);
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [messages.length, pending, live, activity.length]);
  const asked = room.waiting && room.messages.find(m => m.id === room.waiting?.messageId);
  return (
    <>
      <div ref={log} role="log" className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        <div className="mx-auto h-full max-w-3xl">
          {origin && (
            <div className="mb-4 grid gap-2 border-b border-border pb-4 wrap-anywhere">
              <Txt tone="muted">Replying to {origin.sender}</Txt>
              <MarkdownRenderer>{origin.content}</MarkdownRenderer>
            </div>
          )}
          {!messages.length && !pending && (
            <div className="flex h-full flex-col items-center justify-center gap-2">
              <MessagesSquare className="size-icon-lg" />
              <Txt variant="heading">{room.parent ? 'Start the thread' : 'Start the conversation'}</Txt>
              <Txt tone="muted">Mention an agent to bring them in.</Txt>
            </div>
          )}
          {messages.map((m, i) => {
            const threads = rooms.filter(r => r.parentThreadId === room.id && r.parentMessageId === m.id);
            const prev = messages[i - 1];
            const followUp = prev?.sender === m.sender && !prev.taskId && !m.taskId;
            return (
              <article key={m.id} className={`group flex items-start gap-3 ${followUp ? 'mt-1' : 'mt-4 first:mt-0'}`}>
                <div className="mt-1 w-avatar-sm shrink-0">{!followUp && <Face name={m.sender} />}</div>
                <div className="min-w-0 flex-1 wrap-anywhere">
                  <div className={`flex items-center gap-2 ${followUp ? 'h-0' : 'min-h-8'}`}>
                    {!followUp && (
                      <Txt as="span" variant="card-title-strong" tone="ink">
                        {m.sender}
                      </Txt>
                    )}
                    {!room.resolved && !threads.length && (
                      <div className="ml-auto opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100">
                        <Button
                          size="icon-md"
                          variant="ghost"
                          title="Start thread"
                          aria-label="Start thread"
                          onClick={() => void run({ id: room.id, messageId: m.id }).catch(() => {})}
                        >
                          <MessageSquarePlus />
                        </Button>
                      </div>
                    )}
                  </div>
                  <MarkdownRenderer>
                    {withMentions(m.taskId ? m.content.replace(/^Completed ".*":\n/, '') : m.content, room.handles)}
                  </MarkdownRenderer>
                  {m.taskId && (
                    <TaskCard
                      groupId={groupId}
                      conversationId={boardId}
                      taskId={m.taskId}
                      onOpenThread={id => void run({ id }).catch(() => {})}
                    />
                  )}
                  {threads.map(t => (
                    <button
                      key={t.id}
                      className="mt-2 flex items-center gap-2 rounded-md border border-border px-2 py-1 text-body-sm text-muted-foreground hover:bg-fill-subtle hover:text-foreground"
                      onClick={() => void run({ id: t.id }).catch(() => {})}
                    >
                      <MessagesSquare className="size-icon-sm" />
                      View thread
                    </button>
                  ))}
                </div>
              </article>
            );
          })}
          {pending && (
            <>
              <article className="mt-4 flex items-start gap-3 opacity-70">
                <div className="mt-1">
                  <Face name="You" />
                </div>
                <div className="min-w-0 flex-1 wrap-anywhere">
                  <div className="flex min-h-8 items-center gap-2">
                    <Txt as="span" variant="card-title-strong" tone="ink">
                      You
                    </Txt>
                  </div>
                  <MarkdownRenderer>{pending}</MarkdownRenderer>
                </div>
              </article>
              {!live.length && (
                <div role="status" className="mt-4 flex items-center gap-3">
                  <div className="flex -space-x-1">
                    {(responders(pending, room).length ? responders(pending, room) : room.handles.slice(0, 3)).map(
                      n => (
                        <Face key={n} name={n} small />
                      ),
                    )}
                  </div>
                  <Txt tone="muted">
                    {responders(pending, room).length
                      ? `${responders(pending, room).join(', ')} ${responders(pending, room).length > 1 ? 'are' : 'is'} thinking`
                      : 'Waiting for the group'}
                  </Txt>
                  <span className="flex gap-1">
                    {[0, 150, 300].map(d => (
                      <span
                        key={d}
                        style={{ animationDelay: `${d}ms` }}
                        className="size-1.5 rounded-full bg-current opacity-50 motion-safe:animate-bounce"
                      />
                    ))}
                  </span>
                </div>
              )}
            </>
          )}
          {live.map((m, i) => (
            <article key={i} className="mt-4 flex items-start gap-3">
              <div className="mt-1 w-avatar-sm shrink-0">
                <Face name={m.sender} />
              </div>
              <div className="min-w-0 flex-1 wrap-anywhere">
                <div className="flex min-h-8 items-center gap-2">
                  <Txt as="span" variant="card-title-strong" tone="ink">
                    {m.sender}
                  </Txt>
                  <Txt tone="muted">Typing…</Txt>
                </div>
                <MarkdownRenderer>{withMentions(m.text, room.handles)}</MarkdownRenderer>
              </div>
            </article>
          ))}
          {!pending && !live.length && activity.length > 0 && (
            <div role="status" className="mt-4 flex items-center gap-3">
              <div className="flex -space-x-1">
                {activity.map(n => (
                  <Face key={n} name={n} small />
                ))}
              </div>
              {note && <Txt tone="muted">{note}.</Txt>}
              <Txt tone="muted">
                {activity.join(', ')} {activity.length > 1 ? 'are' : 'is'} working
              </Txt>
            </div>
          )}
        </div>
      </div>
      {asked && room.waiting && !pending && (
        <div className="mx-auto mb-2 w-[calc(100%-2rem)] max-w-3xl">
          <Notice variant="info" title={`${room.waiting.handle} needs your answer to continue`}>
            <Notice.Message>{preview(asked.content)}</Notice.Message>
          </Notice>
        </div>
      )}
      {room.resolved ? (
        <div className="mx-auto mb-4 w-[calc(100%-2rem)] max-w-3xl rounded-xl border border-dashed border-border p-3 text-center">
          <Txt tone="muted">This thread is resolved. Its outcome was posted back to the conversation.</Txt>
        </div>
      ) : (
        <ChatInput
          room={room}
          // Posting never waits on the group, so the composer stays usable while a post is being stored.
          busy={false}
          placeholder={room.waiting ? `Answer ${room.waiting.handle}` : undefined}
          send={content => run({ id: room.id, content })}
        />
      )}
    </>
  );
}

export interface GroupChatProps {
  groupId: string;
  /** The conversation in the URL; the most recent one opens when there is none. */
  conversationId?: string;
  /** Called when another top-level conversation opens, so the host can put it in the URL. */
  onOpenConversation: (conversationId: string, options?: { replace?: boolean }) => void;
}

/** A group's conversations: the list on the left, the open transcript, and its side threads. */
export function GroupChat({ groupId, conversationId, onOpenConversation }: GroupChatProps) {
  const api = useMastraClient();
  const client = useQueryClient();
  const queryKey = ['group-conversations', groupId];
  async function requestRoom({ title, id, messageId, content }: Command): Promise<Snapshot> {
    const group = api.getGroup(groupId);
    let room: ManagedRoom | undefined;
    if (title) room = await (await group.createConversation({ title })).details();
    else if (id && messageId) room = await (await group.getConversation(id).thread({ messageId })).details();
    else if (id && content) {
      // A post is only stored here; replies arrive as whole posts on the event subscription.
      await group.getConversation(id).post({ content });
      room = await group.getConversation(id).details();
    } else if (id) room = await group.getConversation(id).details();
    const rooms = await group.listConversations();
    return { rooms, room };
  }
  const query = useQuery({
    queryKey,
    queryFn: async () => {
      const data = await requestRoom({});
      const first = data.rooms.find(r => r.id === conversationId) ?? data.rooms.find(r => !r.parentThreadId);
      return first ? requestRoom({ id: first.id }) : data;
    },
    staleTime: Infinity,
  });
  const [stack, setStack] = useState<ManagedRoom[]>([]);
  const [live, setLive] = useState<Record<string, Live[]>>({});
  const [creating, create] = useState(false);
  const [panel, setPanel] = useState<'people' | 'tasks'>();
  const people = panel !== undefined;
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const action = useMutation({
    mutationFn: requestRoom,
    onSuccess: (data, cmd) => {
      const next = data.room;
      if (!next) return;
      if (cmd.content) void client.invalidateQueries({ queryKey: ['group-tasks', groupId] });
      const parent = next.parent;
      if (parent) {
        setStack(old => {
          const index = old.findIndex(r => r.id === parent.threadId);
          return [...old.slice(0, index + 1), next];
        });
        client.setQueryData(queryKey, { ...data, room: query.data?.room });
      } else {
        setStack([next]);
        client.setQueryData(queryKey, data);
        if (next.id !== conversationId) onOpenConversation(next.id);
        setPreviews(old => ({ ...old, [next.id]: visibleMessages(next).at(-1)?.content ?? '' }));
      }
      create(false);
      if (!cmd.content) setPanel(undefined);
    },
  });
  const { rooms = [], room } = query.data ?? {};
  const root = stack[0] ?? room;
  const { mutate, isPending } = action;
  useEffect(() => {
    // Opening a group selects its latest conversation: record it in the URL.
    if (!conversationId && root) onOpenConversation(root.id, { replace: true });
  }, [conversationId, root, onOpenConversation]);
  useEffect(() => {
    // Back and forward change the URL without a click: follow it.
    if (conversationId && root && conversationId !== root.id && !isPending) mutate({ id: conversationId });
  }, [conversationId, root, isPending, mutate]);
  const [activity, setActivity] = useState<string[]>([]);
  const [note, setNote] = useState<string>();
  const busyRef = useRef(false);
  busyRef.current = action.isPending;
  const rootId = root?.id;
  useEffect(() => {
    // Follow turns this tab didn't start: Slack, other tabs, resumed exchanges, and task work.
    if (!rootId) return;
    const abort = new AbortController();
    const conversation = api.getGroup(groupId).getConversation(rootId);
    const refresh = () => {
      if (busyRef.current) return;
      void requestRoom({ id: rootId })
        .then(data => {
          client.setQueryData(queryKey, data);
          // After a post from this tab the open conversation is drawn from the stack: update it there too.
          const next = data.room;
          if (next) setStack(old => (old[0]?.id === next.id ? [next, ...old.slice(1)] : old));
        })
        .catch(() => {});
    };
    void (async () => {
      const events = await conversation.subscribe(abort.signal);
      for await (const event of events) {
        if (event.type === 'participant.started') setActivity(old => [...new Set([...old, event.handle])]);
        if (event.type === 'participant.finished') setActivity(old => old.filter(h => h !== event.handle));
        if (event.type === 'handoff') setNote(`${event.from} handed off to ${event.to}`);
        if (event.type === 'task.updated') void client.invalidateQueries({ queryKey: ['group-tasks', groupId] });
        if (event.type === 'thread.message.created' || event.type === 'thread.resolved') {
          // A thread's work can run on after the post that started it: refresh it if it's open.
          const threadId = event.threadId;
          void api
            .getGroup(groupId)
            .getConversation(threadId)
            .details()
            .then(next =>
              setStack(old => (old.some(r => r.id === threadId) ? old.map(r => (r.id === threadId ? next : r)) : old)),
            )
            .catch(() => {});
        }
        if (event.type === 'turn.completed' || event.type === 'turn.failed') {
          setActivity([]);
          setNote(undefined);
        }
        if (
          ['message.created', 'turn.completed', 'thread.created', 'thread.resolved', 'human.requested'].includes(
            event.type,
          )
        )
          refresh();
      }
    })().catch(() => {});
    return () => abort.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupId, rootId]);
  const group = useQuery({
    queryKey: ['group', groupId],
    queryFn: () => api.getGroup(groupId).details(),
  });
  const thread = stack.at(-1)?.parent ? stack.at(-1) : undefined;
  function open(cmd: Command) {
    if (!stack.length && room) setStack([room]);
    return action.mutateAsync(cmd).then(() => {});
  }
  const props = { rooms, run: open, busy: action.isPending };
  const threadCounts: Record<string, number> = {};
  for (const r of rooms)
    if (r.parentThreadId) threadCounts[r.parentThreadId] = (threadCounts[r.parentThreadId] ?? 0) + 1;
  const sending = action.isPending ? action.variables : undefined;
  return (
    <div className="flex h-full min-h-0 flex-col">
      {(query.error || action.error) && (
        <div
          role="alert"
          className="flex items-center gap-3 border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-body-sm"
        >
          <span className="flex-1">{(query.error ?? action.error)?.message}</span>
          <Button size="icon-md" variant="ghost" aria-label="Dismiss error" onClick={() => action.reset()}>
            <X />
          </Button>
        </div>
      )}
      <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden md:flex-row">
        <aside className="shrink-0 overflow-auto border-border bg-fill-subtle p-2 max-md:max-h-36 md:w-56 md:border-r">
          <div className="mb-2 flex items-center justify-between px-2 py-1">
            <Txt tone="muted">Conversations</Txt>
            <Button
              size="icon-md"
              variant="ghost"
              aria-label="New conversation"
              title="New conversation"
              onClick={() => create(!creating)}
            >
              <SquarePen />
            </Button>
          </div>
          {(creating || !rooms.length) && (
            <form
              className="mb-3 grid gap-2"
              onSubmit={e => {
                e.preventDefault();
                const title = new FormData(e.currentTarget).get('title')?.toString().trim();
                if (title) action.mutate({ title });
              }}
            >
              <Input name="title" required placeholder="Conversation name" aria-label="Conversation name" />
              <Button type="submit">Create</Button>
            </form>
          )}
          {rooms
            .filter(r => !r.parentThreadId)
            .map(r => (
              <button
                key={r.id}
                aria-label={r.title}
                aria-current={root?.id === r.id}
                className="mb-1 grid w-full gap-1 rounded-lg px-3 py-3 text-left hover:bg-fill-subtle aria-[current=true]:bg-fill"
                onClick={() => action.mutate({ id: r.id })}
              >
                <span className="flex items-baseline gap-2">
                  <span className="flex-1 truncate text-subheading text-foreground">{r.title}</span>
                  <RelativeTimestamp value={new Date(r.updatedAt)} className="shrink-0" />
                </span>
                <span className="truncate">
                  <Txt as="span" tone="muted">
                    {preview((root?.id === r.id ? visibleMessages(root).at(-1)?.content : previews[r.id]) ?? '') ||
                      'No messages yet'}
                  </Txt>
                </span>
                {threadCounts[r.id] ? (
                  <Txt as="span" variant="caption" tone="muted">
                    {threadCounts[r.id]} {threadCounts[r.id] === 1 ? 'thread' : 'threads'}
                  </Txt>
                ) : null}
              </button>
            ))}
        </aside>
        {root ? (
          <>
            <section
              key={root.id}
              className={
                thread || people ? 'hidden min-w-0 flex-1 flex-col lg:flex' : 'flex min-h-0 min-w-0 flex-1 flex-col'
              }
            >
              <header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border px-4">
                <div className="truncate">
                  <Txt variant="heading">{rooms.find(r => r.id === root.id)?.title}</Txt>
                </div>
                <div className="flex gap-1">
                  <Button
                    variant="ghost"
                    icon={<ListTodo />}
                    onClick={() => {
                      setStack([root]);
                      setPanel(panel === 'tasks' ? undefined : 'tasks');
                    }}
                  >
                    Tasks
                  </Button>
                  <Button
                    variant="ghost"
                    icon={<Users />}
                    onClick={() => {
                      setStack([root]);
                      setPanel(panel === 'people' ? undefined : 'people');
                    }}
                  >
                    {root.handles.length} agents
                  </Button>
                </div>
              </header>
              <Transcript
                {...props}
                groupId={groupId}
                boardId={root.id}
                room={root}
                pending={sending?.id === root.id ? sending.content : undefined}
                live={live[root.id]}
                activity={activity}
                note={note}
              />
            </section>
            {(thread || people) && (
              <aside className="flex min-h-0 min-w-0 flex-1 flex-col border-l border-border lg:max-w-96">
                <header className="flex h-14 shrink-0 items-center justify-between border-b border-border px-4">
                  <Txt variant="heading">{panel === 'tasks' ? 'Tasks' : people ? 'Participants' : 'Thread'}</Txt>
                  <Button
                    size="icon-md"
                    variant="ghost"
                    aria-label="Close panel"
                    onClick={() => {
                      setPanel(undefined);
                      setStack(stack.slice(0, -1));
                    }}
                  >
                    <X />
                  </Button>
                </header>
                {panel === 'tasks' ? (
                  <TaskBoard key={root.id} groupId={groupId} conversationId={root.id} handles={root.handles} />
                ) : thread ? (
                  <Transcript
                    key={thread.id}
                    {...props}
                    groupId={groupId}
                    boardId={root.id}
                    room={thread}
                    origin={stack.at(-2)?.messages.find(m => m.id === thread.parent?.messageId)}
                    pending={sending?.id === thread.id ? sending.content : undefined}
                    live={live[thread.id]}
                  />
                ) : (
                  <div className="min-h-0 overflow-y-auto">
                    {root.handles.map(name => (
                      <div key={name} className="flex items-center gap-3 p-4">
                        <Face name={name} />
                        <div>
                          <Txt tone="ink">@{name}</Txt>
                          <div>
                            <Txt tone="muted">
                              {participation[group.data?.participants[name]?.participation ?? 'mention']}
                            </Txt>
                          </div>
                        </div>
                      </div>
                    ))}
                    <div className="border-t border-border p-4">
                      <Txt variant="heading">Channels</Txt>
                      <AgentChannels agentId={groupId} />
                    </div>
                  </div>
                )}
              </aside>
            )}
          </>
        ) : (
          <div className="m-auto">
            <Txt tone="muted">
              {query.isPending ? 'Loading conversations…' : 'Create a conversation to get started.'}
            </Txt>
          </div>
        )}
      </div>
    </div>
  );
}
