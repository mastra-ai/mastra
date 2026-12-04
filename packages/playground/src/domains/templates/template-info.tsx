import { InlineCode } from '@mastra/playground-ui/components/InlineCode';
import { KeyValueList } from '@mastra/playground-ui/components/KeyValueList';
import type { KeyValueListItemData } from '@mastra/playground-ui/components/KeyValueList';
import { SkeletonText } from '@mastra/playground-ui/components/Skeleton';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { IconBranch } from '@mastra/playground-ui/icons/central/IconBranch';
import { IconCircleInfo } from '@mastra/playground-ui/icons/central/IconCircleInfo';
import { IconPackage } from '@mastra/playground-ui/icons/central/IconPackage';
import { GithubIcon } from '@mastra/playground-ui/icons/GithubIcon';
import { quietTextHover } from '@mastra/playground-ui/primitives/typography';
import { cn } from '@mastra/playground-ui/utils/cn';

type TemplateInfoProps = {
  title?: string;
  description?: string;
  imageURL?: string;
  githubUrl?: string;
  infoData?: KeyValueListItemData[];
  isLoading?: boolean;
  templateSlug?: string;
};

export function TemplateInfo({ title, description, githubUrl, isLoading, infoData, templateSlug }: TemplateInfoProps) {
  // Generate branch name that will be created
  const branchName = templateSlug ? `feat/install-template-${templateSlug}` : 'feat/install-template-[slug]';

  return (
    <>
      <div className="mt-5 grid items-center">
        <div className={cn('flex items-center gap-3', '[&>svg]:h-[1.2em] [&>svg]:w-[1.2em] [&>svg]:opacity-50')}>
          <IconPackage />
          <h2 className="min-w-0 flex-1">
            {isLoading ? (
              <SkeletonText line="text-title" className="h-5 w-1/2" />
            ) : (
              <Txt as="span" variant="title" className="block">
                {title}
              </Txt>
            )}
          </h2>
        </div>
      </div>
      <div className="grid gap-x-24 lg:grid-cols-[1fr_1fr]">
        <div className="grid">
          {isLoading ? (
            <div className="mt-2 mb-4">
              <SkeletonText line="text-body" className="w-3/4" />
            </div>
          ) : (
            <Txt tone="muted" className="mt-2 mb-4">
              {description}
            </Txt>
          )}

          {/* Git Branch Notice */}
          {templateSlug && (
            <div className={cn('mb-4 rounded-lg bg-nested p-4', 'flex items-start gap-3')}>
              <div className="mt-0.5 shrink-0">
                <IconCircleInfo className="h-[1.1em] w-[1.1em] text-info-indicator" />
              </div>
              <div className="flex-1 space-y-2">
                <div className="flex items-center gap-2">
                  <IconBranch className="h-[1em] w-[1em] text-muted-foreground" />
                  <Txt as="span" variant="subheading" tone="ink">
                    A new Git branch will be created
                  </Txt>
                </div>
                <div className="space-y-1">
                  <Txt tone="muted" as="p" variant="caption">
                    <Txt as="span" variant="column">
                      Branch name:
                    </Txt>{' '}
                    <InlineCode>{branchName}</InlineCode>
                  </Txt>
                  <Txt tone="muted" as="p" variant="caption">
                    This ensures safe installation with easy rollback if needed. Your main branch remains unchanged.
                  </Txt>
                </div>
              </div>
            </div>
          )}

          {githubUrl && (
            <a
              href={githubUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={cn(quietTextHover, 'mt-auto flex items-center gap-2')}
            >
              <GithubIcon />
              <Txt as="span" variant="body" className="block">
                {githubUrl?.split('/')?.pop()}
              </Txt>
            </a>
          )}
        </div>

        {infoData && <KeyValueList data={infoData} labelsAreHidden isLoading={isLoading} />}
      </div>
    </>
  );
}
