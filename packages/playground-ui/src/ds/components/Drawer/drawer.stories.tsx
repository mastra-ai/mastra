import type { Meta, StoryObj } from '@storybook/react-vite';
import * as React from 'react';

import { Button } from '../Button';
import { DataPanel } from '../DataPanel';
import { Field, FieldLabel } from '../Field';
import { Input } from '../Input';
import { TooltipProvider } from '../Tooltip';
import { createDrawerHandle } from './create-drawer-handle';
import {
  Drawer,
  DrawerBody,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerSwipeArea,
  DrawerTitle,
  DrawerTrigger,
} from './drawer';
import type { DrawerSize } from './drawer';
import { raisedSurfaceStyle } from '@/ds/primitives/raised-surface';

const meta: Meta<typeof Drawer> = {
  title: 'Design System/Feedback/Drawer',
  component: Drawer,
  parameters: {
    layout: 'centered',
  },
};

export default meta;
type Story = StoryObj<typeof Drawer>;

export const Default: Story = {
  render: () => (
    <Drawer>
      <DrawerTrigger asChild>
        <Button>Open bottom drawer</Button>
      </DrawerTrigger>
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>Notifications</DrawerTitle>
          <DrawerDescription>You are all caught up. Good job!</DrawerDescription>
        </DrawerHeader>
        <DrawerBody>
          <p className="text-caption text-muted-foreground">
            Swipe down or press the close button to dismiss this sheet.
          </p>
        </DrawerBody>
        <DrawerFooter>
          <DrawerClose asChild>
            <Button>Close</Button>
          </DrawerClose>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  ),
};

const sideOptions = [
  {
    side: 'bottom',
    label: 'Bottom',
    title: 'Notifications',
    description: 'A panel that slides up from the bottom edge.',
    body: 'Swipe down or press the close button to dismiss this sheet.',
  },
  {
    side: 'right',
    label: 'Right',
    title: 'Library',
    description: 'A panel that slides in from the right edge.',
    body: 'Swipe right to dismiss, or use the close button.',
  },
  {
    side: 'left',
    label: 'Left',
    title: 'Navigation',
    description: 'A panel that slides in from the left edge.',
    body: 'Swipe left to dismiss, or use the close button.',
  },
  {
    side: 'top',
    label: 'Top',
    title: 'Announcement',
    description: 'A panel that slides in from the top edge.',
    body: 'Swipe up to dismiss, or use the close button.',
  },
] as const;

export const Sides: Story = {
  render: () => (
    <div className="flex flex-wrap justify-center gap-2">
      {sideOptions.map(({ side, label, title, description, body }) => (
        <Drawer key={side} side={side}>
          <DrawerTrigger asChild>
            <Button>{label}</Button>
          </DrawerTrigger>
          <DrawerContent>
            <DrawerHeader>
              <DrawerTitle>{title}</DrawerTitle>
              <DrawerDescription>{description}</DrawerDescription>
            </DrawerHeader>
            <DrawerBody>
              <p className="text-caption text-muted-foreground">{body}</p>
            </DrawerBody>
            <DrawerFooter>
              <DrawerClose asChild>
                <Button>Close</Button>
              </DrawerClose>
            </DrawerFooter>
          </DrawerContent>
        </Drawer>
      ))}
    </div>
  ),
};

type RepositoryPanelProps = {
  title?: string;
  description?: string;
  size?: DrawerSize;
};

function RepositoryPanel({
  title = 'Repository setup',
  description = 'Select the repository and branch to attach to this project.',
  size,
}: RepositoryPanelProps) {
  return (
    <DrawerContent size={size}>
      <DrawerHeader>
        <DrawerTitle>{title}</DrawerTitle>
        <DrawerDescription>{description}</DrawerDescription>
      </DrawerHeader>
      <DrawerBody>
        <div className="grid gap-4">
          <Field>
            <FieldLabel>Repository</FieldLabel>
            <Input defaultValue="mastra-ai/mastra" />
          </Field>
          <Field>
            <FieldLabel>Branch</FieldLabel>
            <Input defaultValue="main" />
          </Field>
        </div>
      </DrawerBody>
      <DrawerFooter>
        <DrawerClose asChild>
          <Button>Cancel</Button>
        </DrawerClose>
        <DrawerClose asChild>
          <Button>Save</Button>
        </DrawerClose>
      </DrawerFooter>
    </DrawerContent>
  );
}

function WorkspaceSurface({ children }: { children: React.ReactNode }) {
  const [deployments, setDeployments] = React.useState(12);

  return (
    <div className="min-h-140 bg-sidebar p-4 sm:p-6">
      <div className="mx-auto grid max-w-6xl gap-4">
        <div className="flex flex-col gap-4 rounded-lg border border-border bg-fill p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="grid gap-1">
            <h2 className="text-heading text-foreground">Deployments</h2>
            <p className="text-caption text-muted-foreground">{deployments} active preview environments</p>
          </div>
          <div className="flex flex-wrap gap-2">{children}</div>
        </div>

        <div className="grid gap-4 lg:grid-cols-[1.4fr_0.8fr]">
          <div className="rounded-lg border border-border bg-background p-4">
            <div className="mb-3 flex items-center justify-between gap-3">
              <div>
                <h3 className="text-subheading text-foreground">Recent runs</h3>
                <p className="text-caption text-muted-foreground">Production checks across connected branches</p>
              </div>
              <Button onClick={() => setDeployments(count => count + 1)}>Queue run</Button>
            </div>
            <div className="grid gap-2">
              {['main', 'release/canary', 'codex/drawer-floating-variant'].map((branch, index) => (
                <div
                  key={branch}
                  className={`${raisedSurfaceStyle} flex items-center justify-between rounded-md px-3 py-2`}
                >
                  <span className="text-column text-foreground">{branch}</span>
                  <span className="text-meta text-muted-foreground">{index === 0 ? 'Ready' : 'Building'}</span>
                </div>
              ))}
            </div>
          </div>

          <div className="rounded-lg border border-border bg-background p-4">
            <h3 className="text-subheading text-foreground">Environment</h3>
            <div className="mt-3 grid gap-3">
              <div className="rounded-md bg-card p-3">
                <p className="text-meta text-muted-foreground">Region</p>
                <p className="text-caption text-foreground">eu-west-1</p>
              </div>
              <div className="rounded-md bg-card p-3">
                <p className="text-meta text-muted-foreground">Runtime</p>
                <p className="text-caption text-foreground">Node.js 22</p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export const Modality: Story = {
  render: () => (
    <WorkspaceSurface>
      <Drawer side="right">
        <DrawerTrigger asChild>
          <Button>Modal</Button>
        </DrawerTrigger>
        <RepositoryPanel title="Modal" description="Dims the page; a click outside closes the panel." />
      </Drawer>

      <Drawer side="right" modal={false}>
        <DrawerTrigger asChild>
          <Button>Non-modal</Button>
        </DrawerTrigger>
        <RepositoryPanel
          title="Non-modal"
          description="The workspace stays usable while the panel is open; close it with its X."
        />
      </Drawer>
    </WorkspaceSurface>
  ),
  parameters: {
    layout: 'fullscreen',
  },
};

const sizeOptions = [
  { size: 'md', label: 'Medium', description: 'The default width: 36rem, for a detail panel or a form.' },
  { size: 'half', label: 'Half', description: 'Half the screen, for content with two columns.' },
  { size: 'wide', label: 'Wide', description: '80% of the screen, for a tree beside its details.' },
  { size: 'full', label: 'Full', description: 'The whole screen, inset like the others.' },
] as const;

export const Sizes: Story = {
  render: () => (
    <WorkspaceSurface>
      {sizeOptions.map(({ size, label, description }) => (
        <Drawer key={size} side="right">
          <DrawerTrigger asChild>
            <Button>{label}</Button>
          </DrawerTrigger>
          <RepositoryPanel title={label} description={description} size={size} />
        </Drawer>
      ))}
    </WorkspaceSurface>
  ),
  parameters: {
    layout: 'fullscreen',
  },
};

function ControlledExample() {
  const [open, setOpen] = React.useState(false);

  return (
    <div className="flex flex-col items-center gap-3">
      <p className="text-caption text-muted-foreground">
        Drawer is <span className="text-foreground">{open ? 'open' : 'closed'}</span>
      </p>
      <Button onClick={() => setOpen(true)}>Open from outside</Button>
      <Drawer side="right" open={open} onOpenChange={setOpen}>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>Controlled drawer</DrawerTitle>
            <DrawerDescription>Open state is owned by the parent component.</DrawerDescription>
          </DrawerHeader>
          <DrawerFooter>
            <Button onClick={() => setOpen(false)}>Close from outside</Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </div>
  );
}

export const Controlled: Story = {
  render: () => <ControlledExample />,
};

export const WithForm: Story = {
  render: () => (
    <Drawer side="right">
      <DrawerTrigger asChild>
        <Button>Edit profile</Button>
      </DrawerTrigger>
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>Edit profile</DrawerTitle>
          <DrawerDescription>Make changes to your profile. Save when you are done.</DrawerDescription>
        </DrawerHeader>
        <DrawerBody>
          <div className="grid gap-4">
            <Field>
              <FieldLabel>Name</FieldLabel>
              <Input defaultValue="John Doe" />
            </Field>
            <Field>
              <FieldLabel>Username</FieldLabel>
              <Input defaultValue="@johndoe" />
            </Field>
          </div>
        </DrawerBody>
        <DrawerFooter>
          <DrawerClose asChild>
            <Button>Cancel</Button>
          </DrawerClose>
          <DrawerClose asChild>
            <Button>Save changes</Button>
          </DrawerClose>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  ),
};

export const Nested: Story = {
  render: () => (
    <Drawer>
      <DrawerTrigger asChild>
        <Button>Open drawer stack</Button>
      </DrawerTrigger>
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>Account</DrawerTitle>
          <DrawerDescription>Nested drawers stack on top of each other, each focus-managed.</DrawerDescription>
        </DrawerHeader>
        <DrawerBody>
          <Drawer>
            <DrawerTrigger asChild>
              <Button>Security settings</Button>
            </DrawerTrigger>
            <DrawerContent>
              <DrawerHeader>
                <DrawerTitle>Security</DrawerTitle>
                <DrawerDescription>Review sign-in activity and update your preferences.</DrawerDescription>
              </DrawerHeader>
              <DrawerBody>
                <ul className="list-disc pl-4 text-caption text-muted-foreground">
                  <li>Passkeys enabled</li>
                  <li>2FA via authenticator app</li>
                  <li>3 signed-in devices</li>
                </ul>
                <div className="mt-4">
                  <Drawer>
                    <DrawerTrigger asChild>
                      <Button>Advanced options</Button>
                    </DrawerTrigger>
                    <DrawerContent>
                      <DrawerHeader>
                        <DrawerTitle>Advanced</DrawerTitle>
                        <DrawerDescription>A third level to demonstrate deep nesting.</DrawerDescription>
                      </DrawerHeader>
                      <DrawerBody>
                        <Field>
                          <FieldLabel>Device name</FieldLabel>
                          <Input defaultValue="Personal laptop" />
                        </Field>
                      </DrawerBody>
                      <DrawerFooter>
                        <DrawerClose asChild>
                          <Button>Done</Button>
                        </DrawerClose>
                      </DrawerFooter>
                    </DrawerContent>
                  </Drawer>
                </div>
              </DrawerBody>
              <DrawerFooter>
                <DrawerClose asChild>
                  <Button>Close</Button>
                </DrawerClose>
              </DrawerFooter>
            </DrawerContent>
          </Drawer>
        </DrawerBody>
        <DrawerFooter>
          <DrawerClose asChild>
            <Button>Close</Button>
          </DrawerClose>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  ),
};

const snapPoints = ['16rem', 1];

export const SnapPoints: Story = {
  render: () => (
    <Drawer snapPoints={snapPoints}>
      <DrawerTrigger asChild>
        <Button>Open snap drawer</Button>
      </DrawerTrigger>
      <DrawerContent className="max-h-[calc(100dvh-3rem)]">
        <DrawerHeader>
          <DrawerTitle>Snap points</DrawerTitle>
          <DrawerDescription>Drag the sheet to snap between a compact peek and full height.</DrawerDescription>
        </DrawerHeader>
        <DrawerBody>
          <div className="grid gap-3">
            {Array.from({ length: 16 }, (_, index) => (
              <div key={index} className="h-12 rounded-md bg-muted" />
            ))}
          </div>
        </DrawerBody>
        <DrawerFooter>
          <DrawerClose asChild>
            <Button>Close</Button>
          </DrawerClose>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  ),
};

function SwipeToOpenExample() {
  return (
    <div className="relative h-80 w-96 overflow-hidden rounded-xl border border-border bg-background">
      <Drawer side="right">
        <DrawerSwipeArea className="absolute inset-y-0 right-0 z-10 w-10">
          {/* The swipe area is invisible; this marks where it is for the demo. */}
          <div aria-hidden className="h-full border-l border-dashed border-border-strong bg-muted/40" />
        </DrawerSwipeArea>
        <div className="flex h-full items-center justify-center px-12 text-center">
          <p className="text-caption text-muted-foreground">Swipe from the right edge to open the drawer.</p>
        </div>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>Library</DrawerTitle>
            <DrawerDescription>Swipe from the edge to jump back into your playlists.</DrawerDescription>
          </DrawerHeader>
          <DrawerFooter>
            <DrawerClose asChild>
              <Button>Close</Button>
            </DrawerClose>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </div>
  );
}

export const SwipeToOpen: Story = {
  render: () => <SwipeToOpenExample />,
};

const actionSheetActions = ['Unfollow', 'Mute', 'Add to favourites', 'Restrict'];

function ActionSheetExample() {
  const [open, setOpen] = React.useState(false);

  return (
    <Drawer open={open} onOpenChange={setOpen}>
      <DrawerTrigger asChild>
        <Button>Open action sheet</Button>
      </DrawerTrigger>
      <DrawerContent>
        <DrawerHeader className="sr-only">
          <DrawerTitle>Profile actions</DrawerTitle>
          <DrawerDescription>Choose an action for this user.</DrawerDescription>
        </DrawerHeader>
        <div className="flex flex-col px-2 py-1">
          {actionSheetActions.map(action => (
            <Button key={action} variant="ghost" className="w-full" onClick={() => setOpen(false)}>
              {action}
            </Button>
          ))}
        </div>
        <DrawerFooter divided>
          <Button variant="destructive-ghost" className="w-full" onClick={() => setOpen(false)}>
            Block user
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
}

export const ActionSheet: Story = {
  render: () => <ActionSheetExample />,
};

// A list that runs to the bottom edge keeps its last row clear of the phone's home indicator.
export const SafeArea: Story = {
  render: () => (
    <Drawer>
      <DrawerTrigger asChild>
        <Button>Choose a model</Button>
      </DrawerTrigger>
      <DrawerContent showCloseButton={false} safeArea>
        <DrawerTitle className="sr-only">Choose a model</DrawerTitle>
        <ul className="flex flex-col px-2">
          {['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'].map(model => (
            <li key={model}>
              <DrawerClose asChild>
                <Button variant="ghost">{model}</Button>
              </DrawerClose>
            </li>
          ))}
        </ul>
      </DrawerContent>
    </Drawer>
  ),
};

const navLinks = [
  'Overview',
  'Components',
  'Utilities',
  'Releases',
  'Accordion',
  'Alert Dialog',
  'Autocomplete',
  'Avatar',
  'Button',
  'Checkbox',
  'Collapsible',
  'Combobox',
  'Context Menu',
  'Dialog',
  'Drawer',
  'Field',
  'Form',
  'Input',
  'Menu',
  'Popover',
  'Progress',
  'Radio',
  'Select',
  'Slider',
  'Switch',
  'Tabs',
  'Toast',
  'Tooltip',
];

export const MobileNavigation: Story = {
  render: () => (
    <Drawer>
      <DrawerTrigger asChild>
        <Button>Open mobile menu</Button>
      </DrawerTrigger>
      <DrawerContent className="h-full max-h-full">
        <DrawerHeader>
          <DrawerTitle>Menu</DrawerTitle>
          <DrawerDescription>Scroll the long list. Swipe down to dismiss.</DrawerDescription>
        </DrawerHeader>
        <DrawerBody>
          <ul className="grid gap-1">
            {navLinks.map(label => (
              <li key={label}>
                <Button variant="ghost" align="start" className="w-full">
                  {label}
                </Button>
              </li>
            ))}
          </ul>
        </DrawerBody>
      </DrawerContent>
    </Drawer>
  ),
};

type ProfilePayload = { title: string; description: string };

const profileDrawer = createDrawerHandle<ProfilePayload>();

function DetachedTriggersExample() {
  return (
    <div className="flex flex-col items-center gap-3">
      <p className="text-caption text-muted-foreground">Triggers live outside the drawer and pass it a payload.</p>
      <div className="flex gap-2">
        <DrawerTrigger
          handle={profileDrawer}
          payload={{ title: 'Profile', description: 'Your public profile details.' }}
          asChild
        >
          <Button>Profile</Button>
        </DrawerTrigger>
        <DrawerTrigger
          handle={profileDrawer}
          payload={{ title: 'Settings', description: 'Manage your workspace settings.' }}
          asChild
        >
          <Button>Settings</Button>
        </DrawerTrigger>
      </div>
      <Drawer side="right" handle={profileDrawer}>
        {({ payload }) => (
          <DrawerContent>
            <DrawerHeader>
              <DrawerTitle>{payload?.title ?? 'Drawer'}</DrawerTitle>
              <DrawerDescription>{payload?.description}</DrawerDescription>
            </DrawerHeader>
            <DrawerFooter>
              <DrawerClose asChild>
                <Button>Close</Button>
              </DrawerClose>
            </DrawerFooter>
          </DrawerContent>
        )}
      </Drawer>
    </div>
  );
}

export const DetachedTriggers: Story = {
  render: () => <DetachedTriggersExample />,
};

function DataPanelDrawerExample() {
  const [open, setOpen] = React.useState(false);

  return (
    <Drawer side="right" open={open} onOpenChange={setOpen}>
      <DrawerTrigger asChild>
        <Button>Open span details</Button>
      </DrawerTrigger>
      <DrawerContent aria-label="Span details" showCloseButton={false}>
        <DataPanel.Header>
          <DataPanel.HeaderContent>
            <DataPanel.Heading>
              <b>Span</b> agent.generate
            </DataPanel.Heading>
            <DataPanel.Metadata>
              <DataPanel.Meta tooltip="Duration 1,234ms">1.2s</DataPanel.Meta>
            </DataPanel.Metadata>
          </DataPanel.HeaderContent>
          <DataPanel.HeaderActions>
            <DataPanel.NextPrevNav onPrevious={() => {}} onNext={() => {}} />
            <DataPanel.CloseButton onClick={() => setOpen(false)} />
          </DataPanel.HeaderActions>
        </DataPanel.Header>
        <DataPanel.Content>
          <p className="text-caption text-muted-foreground">
            A detail drawer: the <code>DataPanel</code> parts go straight into <code>DrawerContent</code>, with the X in
            the header.
          </p>
        </DataPanel.Content>
      </DrawerContent>
    </Drawer>
  );
}

export const WithDataPanel: Story = {
  render: () => (
    <TooltipProvider>
      <DataPanelDrawerExample />
    </TooltipProvider>
  ),
};

function SiblingsWithDepthExample() {
  const [resultOpen, setResultOpen] = React.useState(false);
  const [scoreOpen, setScoreOpen] = React.useState(false);

  const closeResult = () => {
    setScoreOpen(false);
    setResultOpen(false);
  };

  return (
    <>
      <Button onClick={() => setResultOpen(true)}>Open result</Button>

      <Drawer
        side="right"
        open={resultOpen}
        onOpenChange={open => {
          if (!open) closeResult();
        }}
      >
        <DrawerContent aria-label="Result" depth={1} showCloseButton={false}>
          <DataPanel.Header>
            <DataPanel.Heading>
              <b>Result</b> item-42
            </DataPanel.Heading>
            <DataPanel.HeaderActions>
              <DataPanel.CloseButton onClick={closeResult} />
            </DataPanel.HeaderActions>
          </DataPanel.Header>
          <DataPanel.Content>
            <p className="text-caption text-muted-foreground">
              The score drawer is a <b>sibling</b> (not nested in the DOM) rendered after this one with a higher{' '}
              <code>depth</code>, so it is narrower and this one peeks out on the left.
            </p>
            <Button onClick={() => setScoreOpen(true)}>Open score</Button>
          </DataPanel.Content>
        </DrawerContent>
      </Drawer>

      <Drawer side="right" open={scoreOpen} onOpenChange={setScoreOpen}>
        <DrawerContent aria-label="Score" depth={2} showCloseButton={false}>
          <DataPanel.Header>
            <DataPanel.Heading>
              <b>Score</b> answer-relevancy
            </DataPanel.Heading>
            <DataPanel.HeaderActions>
              <DataPanel.CloseButton onClick={() => setScoreOpen(false)} />
            </DataPanel.HeaderActions>
          </DataPanel.Header>
          <DataPanel.Content>
            <p className="text-caption text-muted-foreground">
              Escape closes this drawer first; the result stays open beneath.
            </p>
          </DataPanel.Content>
        </DrawerContent>
      </Drawer>
    </>
  );
}

export const SiblingsWithDepth: Story = {
  render: () => (
    <TooltipProvider>
      <SiblingsWithDepthExample />
    </TooltipProvider>
  ),
};
