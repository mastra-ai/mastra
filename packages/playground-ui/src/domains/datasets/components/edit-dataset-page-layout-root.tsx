import type { ReactNode } from 'react';
import { Card, CardContent } from '@/ds/components/Card';
import { PageHeader } from '@/ds/components/PageHeader';
import { PageLayout } from '@/ds/components/PageLayout';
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
        <div className="w-full max-w-2xl overflow-y-auto">
          <PageHeader className="my-6">
            <PageHeader.Title>
              <IconServer1 /> Edit dataset
            </PageHeader.Title>
            <PageHeader.Description>{name}</PageHeader.Description>
          </PageHeader>
          <Card>
            <CardContent>{children}</CardContent>
          </Card>
        </div>
      </div>
    </PageLayout>
  );
}
