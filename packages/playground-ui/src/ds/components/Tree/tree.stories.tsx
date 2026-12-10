import type { Meta, StoryObj } from '@storybook/react-vite';
import { FolderGit2 } from 'lucide-react';
import { useState, useCallback } from 'react';
import { Button } from '../Button';
import { Card, CardContent } from '../Card';
import { TooltipProvider } from '../Tooltip';
import { Tree } from './tree';
import { IconFileBend } from '@/ds/icons/central/IconFileBend';
import { IconFileText } from '@/ds/icons/central/IconFileText';
import { IconFolder1 } from '@/ds/icons/central/IconFolder1';
import { IconFolderAddRight } from '@/ds/icons/central/IconFolderAddRight';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import { IconScript } from '@/ds/icons/central/IconScript';
import { TrashIcon } from '@/ds/icons/TrashIcon';

const meta: Meta<typeof Tree> = {
  title: 'Design System/DataDisplay/Tree',
  component: Tree,
  parameters: {
    layout: 'centered',
  },
};

export default meta;
type Story = StoryObj<typeof Tree>;

export const Default: Story = {
  render: () => (
    <div className="w-75">
      <Tree>
        <Tree.Folder defaultOpen>
          <Tree.FolderTrigger>
            <Tree.Icon tone="muted">
              <IconFolder1 />
            </Tree.Icon>
            <Tree.Label>src</Tree.Label>
          </Tree.FolderTrigger>
          <Tree.FolderContent>
            <Tree.File id="src/index.ts">
              <Tree.Icon tone="ink">
                <IconScript />
              </Tree.Icon>
              <Tree.Label>index.ts</Tree.Label>
            </Tree.File>
            <Tree.Folder defaultOpen>
              <Tree.FolderTrigger>
                <Tree.Icon tone="muted">
                  <IconFolder1 />
                </Tree.Icon>
                <Tree.Label>components</Tree.Label>
              </Tree.FolderTrigger>
              <Tree.FolderContent>
                <Tree.File id="src/components/App.tsx">
                  <Tree.Icon tone="ink">
                    <IconScript />
                  </Tree.Icon>
                  <Tree.Label>App.tsx</Tree.Label>
                </Tree.File>
              </Tree.FolderContent>
            </Tree.Folder>
            <Tree.File id="src/utils.ts">
              <Tree.Icon tone="ink">
                <IconScript />
              </Tree.Icon>
              <Tree.Label>utils.ts</Tree.Label>
            </Tree.File>
          </Tree.FolderContent>
        </Tree.Folder>
        <Tree.File id="package.json">
          <Tree.Icon tone="muted">
            <IconFileText />
          </Tree.Icon>
          <Tree.Label>package.json</Tree.Label>
        </Tree.File>
        <Tree.File id="README.md">
          <Tree.Icon tone="ink">
            <IconFileText />
          </Tree.Icon>
          <Tree.Label>README.md</Tree.Label>
        </Tree.File>
        <Tree.File id="LICENSE">
          <Tree.Icon tone="muted">
            <IconFileBend />
          </Tree.Icon>
          <Tree.Label>LICENSE</Tree.Label>
        </Tree.File>
      </Tree>
    </div>
  ),
};

function WithSelectionExample() {
  const [selected, setSelected] = useState('src/index.ts');

  return (
    <div className="w-75">
      <Tree selectedId={selected} onSelect={setSelected}>
        <Tree.Folder defaultOpen>
          <Tree.FolderTrigger>
            <Tree.Icon tone="muted">
              <IconFolder1 />
            </Tree.Icon>
            <Tree.Label>src</Tree.Label>
          </Tree.FolderTrigger>
          <Tree.FolderContent>
            <Tree.File id="src/index.ts">
              <Tree.Icon tone="ink">
                <IconScript />
              </Tree.Icon>
              <Tree.Label>index.ts</Tree.Label>
            </Tree.File>
            <Tree.File id="src/utils.ts">
              <Tree.Icon tone="ink">
                <IconScript />
              </Tree.Icon>
              <Tree.Label>utils.ts</Tree.Label>
            </Tree.File>
          </Tree.FolderContent>
        </Tree.Folder>
        <Tree.File id="package.json">
          <Tree.Icon tone="muted">
            <IconFileText />
          </Tree.Icon>
          <Tree.Label>package.json</Tree.Label>
        </Tree.File>
      </Tree>
    </div>
  );
}

export const WithSelection: Story = {
  render: () => <WithSelectionExample />,
};

/** `variant="inset"`: the tree as a well inside a card, its selected row's wash kept clear of the rounded edge. */
export const Inset: Story = {
  render: () => (
    <Card className="w-75">
      <CardContent>
        <Tree variant="inset" selectedId="pages/onboarding">
          <Tree.File id="pages/onboarding">
            <Tree.Icon tone="muted">
              <IconFileText />
            </Tree.Icon>
            <Tree.Label>Onboarding</Tree.Label>
          </Tree.File>
          <Tree.File id="pages/billing">
            <Tree.Icon tone="muted">
              <IconFileText />
            </Tree.Icon>
            <Tree.Label>Billing</Tree.Label>
          </Tree.File>
          <Tree.File id="pages/roadmap">
            <Tree.Icon tone="muted">
              <IconFileText />
            </Tree.Icon>
            <Tree.Label>Roadmap</Tree.Label>
          </Tree.File>
        </Tree>
      </CardContent>
    </Card>
  ),
};

export const WithActions: Story = {
  render: () => (
    <TooltipProvider>
      <div className="w-75">
        <Tree>
          <Tree.Folder defaultOpen>
            <Tree.FolderTrigger
              actions={
                <span className="opacity-0 group-hover:opacity-100">
                  <Button size="icon-sm" variant="ghost" tooltip="Add folder">
                    <IconFolderAddRight />
                  </Button>
                </span>
              }
            >
              <Tree.Icon tone="muted">
                <IconFolder1 />
              </Tree.Icon>
              <Tree.Label>src</Tree.Label>
            </Tree.FolderTrigger>
            <Tree.FolderContent>
              <Tree.File id="src/index.ts">
                <Tree.Icon tone="ink">
                  <IconScript />
                </Tree.Icon>
                <Tree.Label>index.ts</Tree.Label>
                <span className="ml-auto shrink-0 opacity-0 group-hover:opacity-100">
                  <Button size="icon-sm" variant="ghost" tooltip="Delete file" onClick={e => e.stopPropagation()}>
                    <TrashIcon />
                  </Button>
                </span>
              </Tree.File>
              <Tree.Folder>
                <Tree.FolderTrigger
                  actions={
                    <span className="opacity-0 group-hover:opacity-100">
                      <Button size="icon-sm" variant="ghost" tooltip="Add file">
                        <IconPlusMedium />
                      </Button>
                    </span>
                  }
                >
                  <Tree.Icon tone="muted">
                    <IconFolder1 />
                  </Tree.Icon>
                  <Tree.Label>components</Tree.Label>
                </Tree.FolderTrigger>
                <Tree.FolderContent>
                  <Tree.File id="src/components/App.tsx">
                    <Tree.Icon tone="ink">
                      <IconScript />
                    </Tree.Icon>
                    <Tree.Label>App.tsx</Tree.Label>
                  </Tree.File>
                </Tree.FolderContent>
              </Tree.Folder>
            </Tree.FolderContent>
          </Tree.Folder>
        </Tree>
      </div>
    </TooltipProvider>
  ),
};

export const CustomContent: Story = {
  render: () => (
    <div className="w-75">
      <Tree>
        <Tree.Folder defaultOpen>
          <Tree.FolderTrigger>
            <Tree.Icon>
              <FolderGit2 className="text-muted-foreground" />
            </Tree.Icon>
            <Tree.Label>packages</Tree.Label>
            <span className="ml-auto text-meta text-muted-foreground">12 items</span>
          </Tree.FolderTrigger>
          <Tree.FolderContent>
            <Tree.File>
              <Tree.Icon>
                <IconScript tone="muted" />
              </Tree.Icon>
              <Tree.Label>core</Tree.Label>
              <span className="ml-auto text-meta text-muted-foreground">v2.1.0</span>
            </Tree.File>
            <Tree.File>
              <Tree.Icon>
                <IconScript tone="muted" />
              </Tree.Icon>
              <Tree.Label>cli</Tree.Label>
              <span className="ml-auto text-meta text-muted-foreground">v1.0.3</span>
            </Tree.File>
          </Tree.FolderContent>
        </Tree.Folder>
      </Tree>
    </div>
  ),
};

interface FileItem {
  id: string;
  name: string;
  type: 'file' | 'folder';
}

function WithInlineCreationExample() {
  const [files, setFiles] = useState<FileItem[]>([
    { id: 'src/index.ts', name: 'index.ts', type: 'file' },
    { id: 'src/utils.ts', name: 'utils.ts', type: 'file' },
  ]);
  const [creating, setCreating] = useState<'file' | 'folder' | null>(null);

  const handleSubmit = useCallback(
    (name: string) => {
      const type = creating ?? 'file';
      setFiles(prev => [...prev, { id: `src/${name}`, name, type }]);
      setCreating(null);
    },
    [creating],
  );

  const handleCancel = useCallback(() => {
    setCreating(null);
  }, []);

  return (
    <TooltipProvider>
      <div className="w-75">
        <Tree>
          <Tree.Folder defaultOpen>
            <Tree.FolderTrigger
              actions={
                <span className="flex gap-0.5 opacity-0 group-hover:opacity-100">
                  <Button size="icon-sm" variant="ghost" tooltip="New file" onClick={() => setCreating('file')}>
                    <IconPlusMedium />
                  </Button>
                  <Button size="icon-sm" variant="ghost" tooltip="New folder" onClick={() => setCreating('folder')}>
                    <IconFolderAddRight />
                  </Button>
                </span>
              }
            >
              <Tree.Icon tone="muted">
                <IconFolder1 />
              </Tree.Icon>
              <Tree.Label>src</Tree.Label>
            </Tree.FolderTrigger>
            <Tree.FolderContent>
              {creating && (
                <Tree.Input
                  type={creating}
                  placeholder={creating === 'folder' ? 'Folder name' : 'File name'}
                  onSubmit={handleSubmit}
                  onCancel={handleCancel}
                />
              )}
              {files.map(file =>
                file.type === 'folder' ? (
                  <Tree.Folder key={file.id}>
                    <Tree.FolderTrigger>
                      <Tree.Icon tone="muted">
                        <IconFolder1 />
                      </Tree.Icon>
                      <Tree.Label>{file.name}</Tree.Label>
                    </Tree.FolderTrigger>
                    <Tree.FolderContent>{null}</Tree.FolderContent>
                  </Tree.Folder>
                ) : (
                  <Tree.File key={file.id} id={file.id}>
                    <Tree.Icon tone="ink">
                      <IconScript />
                    </Tree.Icon>
                    <Tree.Label>{file.name}</Tree.Label>
                  </Tree.File>
                ),
              )}
            </Tree.FolderContent>
          </Tree.Folder>
        </Tree>
      </div>
    </TooltipProvider>
  );
}

export const WithInlineCreation: Story = {
  render: () => <WithInlineCreationExample />,
};
