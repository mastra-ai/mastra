import {
  Dialog,
  DialogAction,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@mastra/playground-ui/components/Dialog';
import { Input } from '@mastra/playground-ui/components/Input';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useMastraClient } from '@mastra/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

export interface CreateGroupDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (groupId: string) => void;
}

/** Names a group and picks which registered agents join it, each under a handle people @mention. */
export function CreateGroupDialog({ open, onOpenChange, onCreated }: CreateGroupDialogProps) {
  const api = useMastraClient();
  const client = useQueryClient();
  const agents = useQuery({ queryKey: ['group-agent-options'], queryFn: () => api.listAgents(), enabled: open });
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
      await client.invalidateQueries({ queryKey: ['groups'] });
      onCreated(group.id);
    },
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={() => add.reset()} pending={add.isPending}>
      <DialogContent size="lg">
        <form
          onSubmit={e => {
            e.preventDefault();
            add.mutate(new FormData(e.currentTarget));
          }}
        >
          <DialogHeader>
            <DialogTitle>New group</DialogTitle>
            <DialogDescription>
              Pick the agents that talk together. Mention one with @handle to ask it.
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            <div className="grid gap-6 py-3">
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
                  Object.entries(agents.data).map(([id, agent]) => (
                    <div key={id} className="border-border1 flex items-center gap-3 rounded-lg border px-3 py-2">
                      <input
                        type="checkbox"
                        name="agent"
                        value={id}
                        aria-label={`Add ${agent.name ?? id}`}
                        className="size-4 accent-current"
                      />
                      <div className="grid min-w-0 flex-1">
                        <Txt as="span" variant="body-sm" tone="ink">
                          {agent.name ?? id}
                        </Txt>
                        <div className="flex items-center gap-1 text-body-sm">
                          <span className="text-neutral3">@</span>
                          <input
                            aria-label={`Handle for ${id}`}
                            name={'handle:' + id}
                            defaultValue={id.toLowerCase().replace(/[^a-z0-9_-]/g, '-')}
                            pattern="[a-z][a-z0-9_\-]*"
                            required
                            className="text-neutral3 min-w-0 flex-1 bg-transparent outline-none focus:text-foreground"
                          />
                        </div>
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
            </div>
          </DialogBody>
          <DialogFooter>
            <DialogCancel>Cancel</DialogCancel>
            <DialogAction type="submit" loading={add.isPending}>
              Create group
            </DialogAction>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
