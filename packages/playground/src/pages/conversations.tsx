import { Button } from '@mastra/playground-ui/components/Button';
import { Input } from '@mastra/playground-ui/components/Input';
import { MarkdownRenderer } from '@mastra/playground-ui/components/MarkdownRenderer';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useMastraClient } from '@mastra/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUp, AtSign, MessageSquarePlus, MessagesSquare, Paperclip, SquarePen, Users, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

type Snapshot = {
  rooms: { id: string; title?: string; parentThreadId?: string; parentMessageId?: string }[];
  room?: {
    id: string;
    members: string[];
    messages: { id: string; sender: string; content: string }[];
    resolved: boolean;
    parent?: { threadId: string; messageId: string };
  };
};

type Command = { id?: string; title?: string; messageId?: string; content?: string };
type ManagedRoom = NonNullable<Snapshot['room']>;
function responders(text: string, room: ManagedRoom) {
  return room.members.filter(n => new RegExp(`(^|\\s)@${n}\\b`, 'i').test(text));
}
function visibleMessages(room: ManagedRoom) {
  return room.messages.filter(m => m.sender === 'You' || m.content.trim() !== 'PASS');
}

const tones = ['bg-blue-500', 'bg-emerald-500', 'bg-amber-500', 'bg-rose-500', 'bg-violet-500', 'bg-cyan-600'];
function Face({ name, small }: { name: string; small?: boolean }) {
  const you = name === 'You';
  const tone = tones[[...name].reduce((n, c) => n + c.charCodeAt(0), 0) % tones.length];
  return (
    <span
      aria-hidden
      className={`flex shrink-0 items-center justify-center rounded-md font-semibold text-white uppercase ${
        you ? 'bg-neutral-500' : tone
      } ${small ? 'size-5 text-meta' : 'size-8 text-caption'}`}
    >
      {name[0]}
    </span>
  );
}

function ChatInput({
  room,
  send,
  busy,
}: {
  room: ManagedRoom;
  send: (content: string) => Promise<void>;
  busy: boolean;
}) {
  const [draft, setDraft] = useState('');
  const [file, setFile] = useState<{ name: string; text: string }>();
  const [error, setError] = useState('');
  const [choice, choose] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const match = draft.match(/(?:^|\s)@([\w-]*)$/);
  const options = match ? room.members.filter(name => name.startsWith(match[1].toLowerCase())) : [];
  function mention(name: string) {
    setDraft(draft.replace(/@[\w-]*$/, `@${name} `));
    choose(0);
    input.current?.focus();
  }
  return (
    <form
      className="relative mx-4 mb-4 rounded-xl border border-border bg-card p-3 shadow-raised focus-within:border-border-strong"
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
        placeholder={room.parent ? 'Reply in thread' : 'Write a message or @mention an agent'}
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
  room,
  rooms,
  run,
  pending,
  live = [],
  busy,
  origin,
}: {
  room: ManagedRoom;
  rooms: Snapshot['rooms'];
  run: (cmd: Command) => Promise<void>;
  pending?: string;
  live?: Live[];
  busy: boolean;
  origin?: ManagedRoom['messages'][number];
}) {
  const log = useRef<HTMLDivElement>(null);
  const messages = visibleMessages(room);
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [messages.length, pending, live]);
  return (
    <>
      <div ref={log} role="log" className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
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
        {messages.map(m => {
          const threads = rooms.filter(r => r.parentThreadId === room.id && r.parentMessageId === m.id);
          return (
            <article key={m.id} className="group mb-4 flex items-start gap-3">
              <div className="mt-1">
                <Face name={m.sender} />
              </div>
              <div className="min-w-0 flex-1 wrap-anywhere">
                <div className="flex min-h-8 items-center gap-2">
                  <strong className="text-subheading text-foreground capitalize">{m.sender}</strong>
                  {m.sender !== 'You' && <Txt tone="muted">Agent</Txt>}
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
                <MarkdownRenderer>{m.content}</MarkdownRenderer>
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
            <article className="mb-4 flex items-start gap-3 opacity-70">
              <div className="mt-1">
                <Face name="You" />
              </div>
              <div className="min-w-0 flex-1 wrap-anywhere">
                <div className="flex min-h-8 items-center gap-2">
                  <strong className="text-subheading text-foreground">You</strong>
                  <Txt tone="muted">Sending…</Txt>
                </div>
                <MarkdownRenderer>{pending}</MarkdownRenderer>
              </div>
            </article>
            {live.map((m, i) => (
              <article key={i} className="mb-4 flex items-start gap-3">
                <div className="mt-1">
                  <Face name={m.sender} />
                </div>
                <div className="min-w-0 flex-1 wrap-anywhere">
                  <div className="flex min-h-8 items-center gap-2">
                    <strong className="text-subheading text-foreground capitalize">{m.sender}</strong>
                    <Txt tone="muted">Typing…</Txt>
                  </div>
                  <MarkdownRenderer>{m.text}</MarkdownRenderer>
                </div>
              </article>
            ))}
            {!live.length && (
              <div role="status" className="mb-4 flex items-center gap-3">
                <div className="flex -space-x-1">
                  {(responders(pending, room).length ? responders(pending, room) : room.members.slice(0, 3)).map(n => (
                    <Face key={n} name={n} small />
                  ))}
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
      </div>
      {room.resolved ? (
        <Txt tone="muted">Thread resolved</Txt>
      ) : (
        <ChatInput room={room} busy={busy} send={content => run({ id: room.id, content })} />
      )}
    </>
  );
}

export default function Groups() {
  const api = useMastraClient();
  const groups = useQuery({ queryKey: ['groups'], queryFn: () => api.listGroups() });
  const agents = useQuery({ queryKey: ['group-agent-options'], queryFn: () => api.listAgents() });
  const [selected, select] = useState<string>();
  const groupId = selected ?? groups.data?.[0]?.id;
  const add = useMutation({
    mutationFn: async (form: FormData) => {
      const participants: Record<string, { id: string; participation: 'mention' | 'observe' }> = {};
      for (const value of form.getAll('agent')) {
        const id = String(value);
        const handle = String(form.get('handle:' + id)).trim();
        if (Object.hasOwn(participants, handle)) throw new Error('Choose unique handles');
        participants[handle] = { id, participation: form.has('observe:' + id) ? 'observe' : 'mention' };
      }
      if (!Object.keys(participants).length) throw new Error('Select at least one agent');
      return api.createGroup({ name: String(form.get('name')), participants });
    },
    onSuccess: async group => {
      await groups.refetch();
      select(group.id);
    },
  });
  if (groups.isPending) return <Txt>Loading groups…</Txt>;
  if (groups.error) return <p role="alert">{groups.error.message}</p>;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="border-border1 flex h-12 shrink-0 items-center gap-3 border-b px-4">
        <Txt variant="label">Groups</Txt>
        <select
          aria-label="Group"
          className="border-border1 bg-surface3 h-8 rounded-md border px-2 text-body-sm"
          value={groupId ?? ''}
          onChange={e => select(e.target.value)}
        >
          {groups.data.map(g => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
          <option value="">+ New group</option>
        </select>
      </header>
      {groupId ? (
        <ManagedRooms key={groupId} groupId={groupId} />
      ) : (
        <div className="flex flex-1 items-start justify-center overflow-y-auto p-8">
          <form
            className="border-border1 bg-surface3 grid w-full max-w-lg gap-6 rounded-xl border p-6"
            onSubmit={e => {
              e.preventDefault();
              add.mutate(new FormData(e.currentTarget));
            }}
          >
            <div className="grid gap-1">
              <h1 className="text-title">Create a group</h1>
              <p className="text-body-sm text-muted-foreground">
                Pick the agents that can talk together in this group.
              </p>
            </div>
            <label className="grid gap-2 text-label">
              Name
              <Input name="name" placeholder="e.g. Launch team" aria-label="Group name" required />
            </label>
            <fieldset className="grid gap-2">
              <legend className="mb-2 text-label">Members</legend>
              {agents.isPending ? (
                <Txt tone="muted">Loading agents…</Txt>
              ) : agents.error ? (
                <p role="alert">{agents.error.message}</p>
              ) : Object.keys(agents.data).length === 0 ? (
                <Txt tone="muted">Register an agent to create a group.</Txt>
              ) : (
                Object.keys(agents.data).map(id => (
                  <div key={id} className="border-border1 flex items-center gap-3 rounded-lg border px-3 py-2">
                    <input
                      type="checkbox"
                      name="agent"
                      value={id}
                      aria-label={`Add ${id}`}
                      className="size-4 accent-current"
                    />
                    <span className="bg-surface1 flex size-7 shrink-0 items-center justify-center rounded-full text-caption font-semibold uppercase">
                      {id[0]}
                    </span>
                    <div className="flex min-w-0 flex-1 items-center gap-1 text-body-sm">
                      <span className="text-neutral3">@</span>
                      <input
                        aria-label={`Handle for ${id}`}
                        name={'handle:' + id}
                        defaultValue={id.toLowerCase().replace(/[^a-z0-9_-]/g, '-')}
                        pattern="[a-z][a-z0-9_\-]*"
                        required
                        className="min-w-0 flex-1 bg-transparent outline-none"
                      />
                    </div>
                    <label
                      className="flex items-center gap-2 text-caption text-muted-foreground"
                      title="Reads every message and may speak without being mentioned"
                    >
                      <input type="checkbox" name={'observe:' + id} className="size-3.5" /> Observe
                    </label>
                  </div>
                ))
              )}
            </fieldset>
            {add.error && (
              <p role="alert" className="text-body-sm text-destructive-foreground">
                {add.error.message}
              </p>
            )}
            <Button type="submit" disabled={add.isPending} className="justify-self-end">
              {add.isPending ? 'Creating…' : 'Create group'}
            </Button>
          </form>
        </div>
      )}
    </div>
  );
}
function ManagedRooms({ groupId }: { groupId: string }) {
  const api = useMastraClient();
  const client = useQueryClient();
  const queryKey = ['group-conversations', groupId];
  async function requestRoom({ title, id, messageId, content }: Command): Promise<Snapshot> {
    let room: ManagedRoom | undefined;
    if (title) room = await api.startGroupConversation(groupId, { title });
    else if (id && messageId) room = await api.branchGroupConversation(id, { messageId });
    else if (id && content) {
      const stream = await api.streamGroupMessage(id, { content });
      setLive({});
      try {
        for await (const event of stream) {
          if (event.type === 'error') throw new Error(event.message);
          if (event.type === 'done') room = event.conversation;
          if (event.type === 'branch') void client.invalidateQueries({ queryKey });
          if (event.type === 'delta')
            setLive(old => {
              const list = [...(old[event.conversationId] ?? [])];
              const last = list.at(-1);
              if (last?.sender === event.sender)
                list[list.length - 1] = { ...last, text: event.replace ? event.text : last.text + event.text };
              else list.push({ sender: event.sender, text: event.text });
              return { ...old, [event.conversationId]: list };
            });
        }
      } finally {
        setLive({});
      }
    } else if (id) room = await api.getGroupConversation(id);
    const rooms = (await api.listGroupConversations()).filter(r => r.groupId === groupId);
    return { rooms, room };
  }
  const query = useQuery({
    queryKey,
    queryFn: async () => {
      const data = await requestRoom({});
      const first = data.rooms.find(r => !r.parentThreadId);
      return first && first.id !== data.room?.id ? requestRoom({ id: first.id }) : data;
    },
    staleTime: Infinity,
  });
  const [stack, setStack] = useState<ManagedRoom[]>([]);
  const [live, setLive] = useState<Record<string, Live[]>>({});
  const [creating, create] = useState(false);
  const [people, showPeople] = useState(false);
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const action = useMutation({
    mutationFn: requestRoom,
    onSuccess: data => {
      const next = data.room;
      if (!next) return;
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
        setPreviews(old => ({ ...old, [next.id]: visibleMessages(next).at(-1)?.content ?? '' }));
      }
      create(false);
      showPeople(false);
    },
  });
  const { rooms = [], room } = query.data ?? {};
  const root = stack[0] ?? room;
  const thread = stack.at(-1)?.parent ? stack.at(-1) : undefined;
  function open(cmd: Command) {
    if (!stack.length && room) setStack([room]);
    return action.mutateAsync(cmd).then(() => {});
  }
  const props = { rooms, run: open, busy: action.isPending };
  const sending = action.isPending ? action.variables : undefined;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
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
            <Txt tone="muted">Chats</Txt>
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
                <span className="truncate text-subheading text-foreground">{r.title}</span>
                <div className="truncate">
                  <Txt tone="muted">
                    {(root?.id === r.id ? visibleMessages(root).at(-1)?.content : previews[r.id]) ||
                      'Open conversation'}
                  </Txt>
                </div>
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
                <Button
                  variant="ghost"
                  icon={<Users />}
                  onClick={() => {
                    setStack([root]);
                    showPeople(!people);
                  }}
                >
                  {root.members.length} agents
                </Button>
              </header>
              <Transcript
                {...props}
                room={root}
                pending={sending?.id === root.id ? sending.content : undefined}
                live={live[root.id]}
              />
            </section>
            {(thread || people) && (
              <aside className="flex min-h-0 min-w-0 flex-1 flex-col border-l border-border lg:max-w-96">
                <header className="flex h-14 shrink-0 items-center justify-between border-b border-border px-4">
                  <Txt variant="heading">{people ? 'Participants' : 'Thread'}</Txt>
                  <Button
                    size="icon-md"
                    variant="ghost"
                    aria-label="Close panel"
                    onClick={() => {
                      showPeople(false);
                      setStack(stack.slice(0, -1));
                    }}
                  >
                    <X />
                  </Button>
                </header>
                {thread ? (
                  <Transcript
                    key={thread.id}
                    {...props}
                    room={thread}
                    origin={stack.at(-2)?.messages.find(m => m.id === thread.parent?.messageId)}
                    pending={sending?.id === thread.id ? sending.content : undefined}
                    live={live[thread.id]}
                  />
                ) : (
                  root.members.map(name => (
                    <div key={name} className="flex items-center gap-3 p-4">
                      <Face name={name} />
                      <div>
                        <Txt tone="ink">@{name}</Txt>
                        <div>
                          <Txt tone="muted">Group member</Txt>
                        </div>
                      </div>
                    </div>
                  ))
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
