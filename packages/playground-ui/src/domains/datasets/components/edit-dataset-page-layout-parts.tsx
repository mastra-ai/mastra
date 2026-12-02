import type { ReactNode } from 'react';
import { Card } from '@/ds/components/Card';
import { MainHeader } from '@/ds/components/MainHeader';
import { PageLayout } from '@/ds/components/PageLayout';
import { Skeleton, SkeletonText } from '@/ds/components/Skeleton';
import { IconServer1 } from '@/ds/icons/central/IconServer1';

export interface EditDatasetPageLayoutProps {
  breadcrumbs: ReactNode;
  /** Under the "Edit dataset" title: the dataset's name, or `EditDatasetPageLayout.NameSkeleton`. */
  name: ReactNode;
  /** The form, its skeleton, or the error that replaces it. */
  children: ReactNode;
}

/** The dataset edit page's frame: a centered card under its title. It only places its slots. */
export function EditDatasetPageLayoutRoot({ breadcrumbs, name, children }: EditDatasetPageLayoutProps) {
  return (
    <PageLayout variant="page" breadcrumbs={breadcrumbs}>
      <h1 className="sr-only">Edit dataset</h1>
      <div />
      <div className="flex h-full items-center justify-center">
        <div className="w-full max-w-2xl overflow-y-auto px-4 py-5">
          <MainHeader className="mb-6 p-0">
            <MainHeader.Column>
              <MainHeader.Title>
                <IconServer1 /> Edit dataset
              </MainHeader.Title>
              <MainHeader.Description>{name}</MainHeader.Description>
            </MainHeader.Column>
          </MainHeader>
          <Card className="p-4">{children}</Card>
        </div>
      </div>
    </PageLayout>
  );
}

/** The dataset's name while the host loads the dataset. */
export function EditDatasetPageNameSkeleton() {
  return <SkeletonText className="w-40" />;
}

/** The form's place while the host loads the dataset. */
export function EditDatasetPageFormSkeleton() {
  return (
    <div role="status" aria-label="Loading dataset" className="flex flex-col gap-4">
      <Skeleton className="h-9 w-full" />
      <Skeleton className="h-9 w-full" />
      <Skeleton className="h-9 w-full" />
    </div>
  );
}
