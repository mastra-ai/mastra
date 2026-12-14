import type { GroupTask } from '@mastra/client-js';
import { Button } from '@mastra/playground-ui/components/Button';
import { Input } from '@mastra/playground-ui/components/Input';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useMastraClient } from '@mastra/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Circle, CircleDot } from 'lucide-react';

const next = { pending: 'in_progress', in_progress: 'completed', completed: 'pending' } as const;
const icons = { pending: Circle, in_progress: CircleDot, completed: Check };

function useTasks(groupId: string, conversationId: string) {
  const api = useMastraClient();
  const client = useQueryClient();
  const queryKey = ['group-tasks', groupId, conversationId];
  const conversation = api.getGroup(groupId).getConversation(conversationId);
  const query = useQuery({ queryKey, queryFn: () => conversation.listTasks() });
  const save = (task: GroupTask) =>
    client.setQueryData<GroupTask[]>(queryKey, (old = []) =>
      old.some(t => t.id === task.id) ? old.map(t => (t.id === task.id ? task : t)) : [...old, task],
    );
  const update = useMutation({
    mutationFn: (task: GroupTask) => conversation.updateTask({ taskId: task.id, status: next[task.status] }),
    onSuccess: save,
  });
  return { conversation, query, save, update };
}

/** Inline card for a transcript post that created or completed a task; reflects the live board state. */
export function TaskCard({
  groupId,
  conversationId,
  taskId,
  onOpenThread,
}: {
  groupId: string;
  conversationId: string;
  taskId: string;
  onOpenThread?: (threadId: string) => void;
}) {
  const { query, update } = useTasks(groupId, conversationId);
  const task = query.data?.find(t => t.id === taskId);
  if (!task) return null;
  const Icon = icons[task.status];
  return (
    <div className="mt-2 flex max-w-md items-center gap-3 rounded-lg border border-border bg-card px-3 py-2">
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={`Mark ${task.content} ${next[task.status].replace('_', ' ')}`}
        title={task.status.replace('_', ' ')}
        disabled={update.isPending}
        onClick={() => update.mutate(task)}
      >
        <Icon />
      </Button>
      <div className="min-w-0 flex-1">
        <Txt tone={task.status === 'completed' ? 'muted' : 'ink'}>{task.content}</Txt>
        <div className="flex gap-2">
          <Txt tone="muted">{task.assignee ? `@${task.assignee}` : 'Unassigned'}</Txt>
          <Txt tone="muted">{task.status.replace('_', ' ')}</Txt>
        </div>
      </div>
      {task.threadId && onOpenThread && (
        <Button size="sm" variant="ghost" onClick={() => onOpenThread(task.threadId)}>
          View work
        </Button>
      )}
    </div>
  );
}

export function TaskBoard({
  groupId,
  conversationId,
  members,
}: {
  groupId: string;
  conversationId: string;
  members: string[];
}) {
  const { conversation, query, save, update } = useTasks(groupId, conversationId);
  const create = useMutation({
    mutationFn: (body: { content: string; assignee?: string }) => conversation.createTask(body),
    onSuccess: save,
  });
  const tasks = query.data ?? [];
  const error = query.error ?? create.error ?? update.error;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <form
        className="grid gap-2 border-b border-border p-4"
        onSubmit={e => {
          e.preventDefault();
          const form = e.currentTarget;
          const data = new FormData(form);
          const content = data.get('content')?.toString().trim();
          const assignee = data.get('assignee')?.toString() || undefined;
          if (content) create.mutate({ content, assignee }, { onSuccess: () => form.reset() });
        }}
      >
        <Input name="content" required placeholder="New task" aria-label="New task" />
        <div className="flex gap-2">
          <select
            name="assignee"
            aria-label="Assignee"
            className="flex-1 rounded-md border border-border bg-transparent px-2 text-body-sm"
          >
            <option value="">Unassigned</option>
            {members.map(m => (
              <option key={m} value={m}>
                @{m}
              </option>
            ))}
          </select>
          <Button type="submit" disabled={create.isPending}>
            Add
          </Button>
        </div>
        {error && <Txt tone="muted">{error.message}</Txt>}
      </form>
      <div className="min-h-0 flex-1 overflow-auto p-2">
        {!tasks.length && (
          <div className="p-4">
            <Txt tone="muted">{query.isPending ? 'Loading tasks…' : 'No tasks yet.'}</Txt>
          </div>
        )}
        {tasks.map(task => {
          const Icon = icons[task.status];
          return (
            <div key={task.id} className="flex items-start gap-3 rounded-lg p-2">
              <Button
                size="icon-md"
                variant="ghost"
                aria-label={`Mark ${task.content} ${next[task.status].replace('_', ' ')}`}
                title={task.status.replace('_', ' ')}
                onClick={() => update.mutate(task)}
              >
                <Icon />
              </Button>
              <div className="min-w-0 flex-1">
                <Txt tone={task.status === 'completed' ? 'muted' : 'ink'}>{task.content}</Txt>
                <div className="flex gap-2">
                  <Txt variant="caption" tone="muted">
                    {task.assignee ? `@${task.assignee}` : 'Unassigned'}
                  </Txt>
                  <Txt variant="caption" tone="muted">
                    {task.status.replace('_', ' ')}
                  </Txt>
                </div>
                {task.result && <Txt tone="muted">{task.result}</Txt>}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
