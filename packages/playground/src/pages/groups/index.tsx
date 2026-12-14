import { ActionRow } from '@mastra/playground-ui/components/ActionRow';
import { Button } from '@mastra/playground-ui/components/Button';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import { RelativeTimestamp } from '@mastra/playground-ui/components/RelativeTimestamp';
import { SearchInput, listSearchProps } from '@mastra/playground-ui/components/SearchInput';
import { Table } from '@mastra/playground-ui/components/Table';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useMastraClient } from '@mastra/react';
import { useQuery } from '@tanstack/react-query';
import { Plus, Users } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { CreateGroupDialog } from '@/domains/groups/create-group-dialog';
import { navCrumb } from '@/domains/navigation/crumbs';

const crumbs = [navCrumb('/groups')];

/** Every group in this resource, newest activity first, with a way to start a new one. */
export default function Groups() {
  const api = useMastraClient();
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState(false);
  const groups = useQuery({ queryKey: ['groups'], queryFn: () => api.listGroups() });
  const needle = search.trim().toLowerCase();
  const shown = (groups.data ?? []).filter(
    g => !needle || g.name.toLowerCase().includes(needle) || Object.keys(g.participants).some(h => h.includes(needle)),
  );

  const actionRow = (
    <ActionRow>
      <ActionRow.Start>
        <div className="max-w-120 flex-1">
          <SearchInput
            {...listSearchProps}
            onValueChange={setSearch}
            label="Search groups"
            placeholder="Search by name or member"
          />
        </div>
      </ActionRow.Start>
      <ActionRow.End>
        <Button variant="primary" icon={<Plus />} onClick={() => setCreating(true)}>
          New group
        </Button>
      </ActionRow.End>
    </ActionRow>
  );

  return (
    <PageLayout variant="page" breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />} actionRow={actionRow}>
      <h1 className="sr-only">Groups</h1>
      {groups.isPending ? (
        <Txt tone="muted">Loading groups…</Txt>
      ) : groups.error ? (
        <p role="alert">{groups.error.message}</p>
      ) : groups.data.length === 0 ? (
        <EmptyState
          iconSlot={<Users />}
          titleSlot="No groups yet"
          descriptionSlot="A group is a set of agents that talk together in shared conversations."
          actionSlot={
            <Button variant="primary" icon={<Plus />} onClick={() => setCreating(true)}>
              New group
            </Button>
          }
        />
      ) : (
        <Table variant="inset" aria-label="Groups">
          <Table.Header>
            <Table.Row>
              <Table.Head className="w-full">Name</Table.Head>
              <Table.Head>Members</Table.Head>
              <Table.Head align="end">Last active</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {shown.map(g => (
              <Table.Row key={g.id}>
                <Table.Cell>
                  <Table.RowLink render={<Link to={`/groups/${g.id}`} />}>{g.name}</Table.RowLink>
                </Table.Cell>
                <Table.Cell>
                  <Txt as="span" variant="body-sm" tone="muted">
                    {Object.entries(g.participants)
                      .map(([h, p]) => '@' + h + (p.participation === 'observe' ? ' (observe)' : ''))
                      .join(', ')}
                  </Txt>
                </Table.Cell>
                <Table.Cell align="end">
                  <RelativeTimestamp value={new Date(g.updatedAt)} />
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      )}
      <CreateGroupDialog open={creating} onOpenChange={setCreating} onCreated={id => navigate(`/groups/${id}`)} />
    </PageLayout>
  );
}
