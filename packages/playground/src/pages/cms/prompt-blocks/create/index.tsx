import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import { PromptBlockEdit, PromptBlockEditLayout } from '@mastra/playground-ui/domains/prompt-blocks';
import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { useStoredPromptBlockMutations } from '@mastra/react/hooks/prompt-blocks';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { navCrumb } from '@/domains/navigation/crumbs';

const crumbs = [navCrumb('/prompts'), { id: 'create-prompt-block', label: 'Create prompt block' }];

function CmsPromptBlocksCreatePage() {
  const { navigate, paths } = useLinkComponent();
  const { createStoredPromptBlock } = useStoredPromptBlockMutations();

  return (
    <PageLayout variant="page" body="fixed" breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />}>
      <h1 className="sr-only">Create prompt block</h1>
      <PromptBlockEdit>
        <PromptBlockEditLayout
          sidebar={
            <>
              <PromptBlockEdit.Details />
              <PromptBlockEdit.Variables />
            </>
          }
          actions={
            <PromptBlockEdit.CreateAction
              onCreate={async params => {
                const block = await createStoredPromptBlock.mutateAsync(params);
                navigate(paths.cmsPromptBlockEditLink(block.id));
              }}
            />
          }
          content={<PromptBlockEdit.Content />}
        />
      </PromptBlockEdit>
    </PageLayout>
  );
}

export { CmsPromptBlocksCreatePage };

export default CmsPromptBlocksCreatePage;
