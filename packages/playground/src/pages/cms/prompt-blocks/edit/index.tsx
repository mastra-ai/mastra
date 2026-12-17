import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import { useParams } from 'react-router';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { navCrumb } from '@/domains/navigation/crumbs';
import { PromptBlockCrumb } from '@/domains/prompt-blocks/prompt-block-crumb';
import { PromptBlockEditBody } from '@/domains/prompt-blocks/prompt-block-edit-body';
import { PromptBlockEditHeaderActions } from '@/domains/prompt-blocks/prompt-block-edit-header-actions';

const crumbs = [navCrumb('/prompts'), { id: 'prompt-block', Component: PromptBlockCrumb }];

function CmsPromptBlocksEditPage() {
  const { promptBlockId } = useParams<{ promptBlockId: string }>();
  // The route always names the block.
  if (!promptBlockId) return null;

  return (
    <PageLayout
      variant="page"
      body="fixed"
      breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />}
      headerActions={<PromptBlockEditHeaderActions blockId={promptBlockId} />}
    >
      <h1 className="sr-only">{promptBlockId}</h1>
      <PromptBlockEditBody blockId={promptBlockId} />
    </PageLayout>
  );
}

export { CmsPromptBlocksEditPage };

export default CmsPromptBlocksEditPage;
