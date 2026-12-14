import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import { useMastraClient } from '@mastra/react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { GroupChat } from '@/domains/groups/group-chat';
import { navCrumb } from '@/domains/navigation/crumbs';

/** One group: its conversations, the open transcript, and side threads. The open conversation lives in the URL. */
export default function Group() {
  const { groupId = '', conversationId } = useParams();
  const navigate = useNavigate();
  const api = useMastraClient();
  const group = useQuery({ queryKey: ['group', groupId], queryFn: () => api.getGroup(groupId).details() });
  const crumbs = [navCrumb('/groups'), { id: 'group', label: group.data?.name ?? 'Group' }];

  return (
    <PageLayout variant="page" body="fixed" breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />}>
      <h1 className="sr-only">{group.data?.name ?? 'Group'}</h1>
      {group.error ? (
        <p role="alert">{group.error.message}</p>
      ) : (
        <GroupChat
          key={groupId}
          groupId={groupId}
          conversationId={conversationId}
          onOpenConversation={(id, options) => navigate(`/groups/${groupId}/conversations/${id}`, options)}
        />
      )}
    </PageLayout>
  );
}
